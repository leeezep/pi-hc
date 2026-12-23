/**
 * `/pi-hc-settings` slash command: configure per-harness `pi-hc.subagent.harnesses` policy from
 * Pi's input box. Pi keeps the rich policy (models, thinking strength ceiling, contextWindow);
 * external harnesses supplied by harness plugins configure optional model allowlists. Persisting is
 * delegated to `subagent-policy-store.ts`; the interactive screen state machine lives in the
 * pure `subagent-policy-ui.ts` module and this file only adapts Pi's TUI/command context to it.
 */
import type { ExtensionAPI, ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { truncateStyled } from './ansi-text.ts';
import {
  discoverHarnessModels,
  PI_HARNESS_ID,
  type HarnessDefinition,
} from './harness.ts';
import { listHarnesses, resolveHarness } from './harness-plugins.ts';
import {
  formatThinkingAllowlist,
  parseContextWindowInput,
  parseModelIdList,
  parseSubagentSettings,
  parseThinkingCeilingInput,
  subagentSettingsPath,
  thinkingLevelsUpTo,
  type ExternalSubagentPolicy,
  type SubagentPolicy,
} from './subagent-policy.ts';
import {
  draftExternalPolicyFromSettings,
  draftPiPolicyFromSettings,
  policySettingsSection,
  projectSettingsPath,
  resolvePolicyWriteTarget,
  writePolicySettingsFile,
  type HarnessPolicy,
} from './subagent-policy-store.ts';
import {
  createPolicyWizardState,
  reducePolicyWizard,
  renderPolicyWizard,
  type PolicyWizardDraft,
  type PolicyWizardEvent,
  type PolicyWizardHarness,
  type PolicyWizardOutcome,
  type PolicyWizardState,
} from './subagent-policy-ui.ts';
import { type ThinkingLevel } from './thinking.ts';

export const SUBAGENT_POLICY_COMMAND = 'pi-hc-settings';

export interface PolicyCommandUi {
  confirm(title: string, message: string): Promise<boolean>;
  notify(message: string, type?: 'info' | 'warning' | 'error'): void;
}

export interface PolicyCommandContext {
  cwd: string;
  hasUI: boolean;
  ui: PolicyCommandUi;
  projectTrusted: boolean;
  availableModels?: string[];
  reload?: () => Promise<void>;
  runWizard?: (state: PolicyWizardState) => Promise<PolicyWizardOutcome>;
}

export interface SubagentPolicyCommandDeps {
  getSettings: () => unknown;
  env?: NodeJS.ProcessEnv;
  systemSettingsPath?: string;
  /** Harness list override for tests. */
  harnesses?: readonly HarnessDefinition[];
  /** External model list discovery override for tests. */
  listModels?: (harness: HarnessDefinition) => Promise<string[]>;
}

export interface PolicyPatch {
  models?: string[];
  thinkingLevels?: ThinkingLevel[];
  contextWindow?: number | null;
}

export type ParsedPolicyCommand =
  | { kind: 'interactive'; harness?: string }
  | { kind: 'show'; harness?: string }
  | { kind: 'harnesses' }
  | { kind: 'help' }
  | { kind: 'reset'; harness?: string }
  | { kind: 'set'; harness: string; patch: PolicyPatch }
  | { kind: 'invalid'; error: string };

function requireModelList(raw: string): { ok: true; models: string[] } | { ok: false; error: string } {
  const models = parseModelIdList(raw);
  return models.length > 0
    ? { ok: true, models }
    : { ok: false, error: 'expected at least one provider/model id' };
}

function parseAssignmentPatch(raw: string): { patch: PolicyPatch; harness?: string } | { error: string } {
  const patch: PolicyPatch = {};
  let harness: string | undefined;
  for (const token of raw.split(/\s+/).filter(Boolean)) {
    const eq = token.indexOf('=');
    if (eq <= 0 || eq === token.length - 1) {
      return { error: `expected key=value assignment; got "${token}"` };
    }
    const key = token.slice(0, eq).toLowerCase();
    const value = token.slice(eq + 1);
    if (key === 'harness') {
      if (harness !== undefined) return { error: 'duplicate harness assignment' };
      if (!value.trim()) return { error: 'harness must be a non-empty id' };
      harness = value.trim();
    } else if (key === 'models' || key === 'model') {
      if (patch.models) return { error: 'duplicate models assignment' };
      const parsed = requireModelList(value);
      if (!parsed.ok) return { error: parsed.error };
      patch.models = parsed.models;
    } else if (key === 'thinking' || key === 'thinkinglevels') {
      if (patch.thinkingLevels) return { error: 'duplicate thinking assignment' };
      const parsed = parseThinkingCeilingInput(value);
      if (!parsed.ok) return { error: parsed.error };
      patch.thinkingLevels = thinkingLevelsUpTo(parsed.ceiling);
    } else if (key === 'context' || key === 'contextwindow') {
      if (patch.contextWindow !== undefined) return { error: 'duplicate context assignment' };
      const parsed = parseContextWindowInput(value);
      if (!parsed.ok) return { error: parsed.error };
      patch.contextWindow = parsed.value;
    } else {
      return { error: `unknown setting "${key}"; expected harness, model/models, thinking or context` };
    }
  }
  if (Object.keys(patch).length === 0 && harness === undefined) return { error: 'expected key=value assignments' };
  return { patch, ...(harness !== undefined ? { harness } : {}) };
}

function extractHarnessOption(tokens: string[]): { harness?: string; rest: string[] } | { error: string } {
  let harness: string | undefined;
  const rest: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token === '--harness') {
      const value = tokens[index + 1];
      if (!value || value.startsWith('--')) return { error: '--harness requires a harness id' };
      if (harness !== undefined) return { error: 'duplicate --harness option' };
      harness = value;
      index += 1;
      continue;
    }
    if (token.startsWith('--harness=')) {
      const value = token.slice('--harness='.length).trim();
      if (!value) return { error: '--harness requires a harness id' };
      if (harness !== undefined) return { error: 'duplicate --harness option' };
      harness = value;
      continue;
    }
    rest.push(token);
  }
  return { harness, rest };
}

export function parsePolicyCommandArgs(args: string): ParsedPolicyCommand {
  const rawTokens = args.trim().split(/\s+/).filter(Boolean);
  if (rawTokens.length === 0) return { kind: 'interactive' };
  const extracted = extractHarnessOption(rawTokens);
  if ('error' in extracted) return { kind: 'invalid', error: extracted.error };
  const { harness: optionHarness, rest: tokens } = extracted;
  if (tokens.length === 0) return { kind: 'interactive', ...(optionHarness ? { harness: optionHarness } : {}) };
  const head = tokens[0]!.toLowerCase();
  const rest = tokens.slice(1).join(' ').trim();

  if (head === 'help' || head === '-h' || head === '--help') return { kind: 'help' };

  if (head === 'harnesses') {
    if (tokens.length > 1) return { kind: 'invalid', error: 'usage: /pi-hc-settings harnesses' };
    if (optionHarness) return { kind: 'show', harness: optionHarness };
    return { kind: 'harnesses' };
  }
  if (head === 'harness') {
    const parts = tokens.slice(1);
    if (parts.length === 0 || (parts.length === 1 && parts[0]!.toLowerCase() === 'list')) {
      if (optionHarness) return { kind: 'show', harness: optionHarness };
      return { kind: 'harnesses' };
    }
    if (parts.length === 1) {
      if (optionHarness && optionHarness !== parts[0]) return { kind: 'invalid', error: 'conflicting harness ids' };
      return { kind: 'show', harness: parts[0] };
    }
    return { kind: 'invalid', error: 'usage: /pi-hc-settings harness list | harness <id>' };
  }

  if (head === 'show' || head === 'status') {
    if (!rest) return { kind: 'show', ...(optionHarness ? { harness: optionHarness } : {}) };
    if (optionHarness) return { kind: 'invalid', error: 'use either --harness or a positional harness id, not both' };
    if (rest.split(/\s+/).length > 1) return { kind: 'invalid', error: 'usage: /pi-hc-settings show [harness]' };
    return { kind: 'show', harness: rest };
  }

  if (head === 'reset' || head === 'clear' || head === 'remove' || head === 'delete') {
    if (!rest) return { kind: 'reset', ...(optionHarness ? { harness: optionHarness } : {}) };
    if (optionHarness) return { kind: 'invalid', error: 'use either --harness or a positional harness id, not both' };
    if (rest.split(/\s+/).length > 1) return { kind: 'invalid', error: 'usage: /pi-hc-settings reset [harness]' };
    return { kind: 'reset', harness: rest };
  }

  if (head === 'model' || head === 'models') {
    const parsed = requireModelList(rest);
    if (!parsed.ok) return { kind: 'invalid', error: parsed.error };
    if (head === 'model' && parsed.models.length !== 1) {
      return { kind: 'invalid', error: 'model expects exactly one provider/model id; use "models <a,b>" for several' };
    }
    return { kind: 'set', harness: optionHarness ?? PI_HARNESS_ID, patch: { models: parsed.models } };
  }
  if (head === 'thinking' || head === 'thinkinglevels') {
    const parsed = parseThinkingCeilingInput(rest);
    if (!parsed.ok) return { kind: 'invalid', error: parsed.error };
    return { kind: 'set', harness: optionHarness ?? PI_HARNESS_ID, patch: { thinkingLevels: thinkingLevelsUpTo(parsed.ceiling) } };
  }
  if (head === 'context' || head === 'contextwindow') {
    const parsed = parseContextWindowInput(rest);
    if (!parsed.ok) return { kind: 'invalid', error: parsed.error };
    return { kind: 'set', harness: optionHarness ?? PI_HARNESS_ID, patch: { contextWindow: parsed.value } };
  }
  if (head === 'set') {
    if (!rest) {
      return {
        kind: 'invalid',
        error: 'usage: /pi-hc-settings set [harness=<id>] model=<provider/model> [thinking=<off..max>] [context=<tokens|none>]',
      };
    }
    const parsed = parseAssignmentPatch(rest);
    if ('error' in parsed) return { kind: 'invalid', error: parsed.error };
    if (optionHarness && parsed.harness && optionHarness !== parsed.harness) {
      return { kind: 'invalid', error: 'conflicting harness ids' };
    }
    const harness = optionHarness ?? parsed.harness ?? PI_HARNESS_ID;
    return { kind: 'set', harness, patch: parsed.patch };
  }
  return { kind: 'invalid', error: `unknown pi-hc-settings action "${tokens[0]}"; run /pi-hc-settings help` };
}

export function formatPolicyLines(harnessId: string, policy: HarnessPolicy): string {
  if (harnessId === PI_HARNESS_ID) {
    const pi = policy as SubagentPolicy;
    return [
      `model: ${pi.models.join(', ')}`,
      `thinking: ${formatThinkingAllowlist(pi.thinkingLevels)}`,
      `contextWindow: ${pi.contextWindow === null ? '不限制' : String(pi.contextWindow)}`,
    ].join('\n');
  }
  const ext = policy as ExternalSubagentPolicy;
  return `model: ${ext.models.length > 0 ? ext.models.join(', ') : '(未配置，使用 harness 插件默认启动)'}`;
}

export function commandHelpText(): string {
  return [
    '/pi-hc-settings — 配置 pi-hc.subagent 按 harness 的模型策略（Pi 一等公民，外部 harness 来自 harness 插件）',
    '',
    '用法:',
    '  /pi-hc-settings [--harness <id>]                 交互式设置所选 harness（主菜单可切换 harness）',
    '  /pi-hc-settings harnesses                         列出可用 harness（Pi + harness 插件）与策略状态',
    '  /pi-hc-settings show [harness]                    查看全部或单个 harness 的策略与配置路径',
    '  /pi-hc-settings model <provider/model> [--harness <id>]    只允许一个模型',
    '  /pi-hc-settings models <a,b,...> [--harness <id>]          替换允许的模型列表',
    '  /pi-hc-settings thinking <level> [--harness pi]            设置 Pi 强度上限（off..max，该等级及以下都允许）',
    '  /pi-hc-settings context <tokens|none> [--harness pi]       设置 Pi 上下文窗口上限/默认（none 不限制）',
    '  /pi-hc-settings set [harness=<id>] model=<id> [thinking=<level>] [context=<tokens|none>]',
    '  /pi-hc-settings reset [harness]                   删除单个 harness 策略；省略 harness 删除整个 pi-hc.subagent',
    '  /pi-hc-settings help                              显示本帮助',
    '',
    '新配置结构: pi-hc.subagent.harnesses.<harness>（破坏性变更：旧的扁平 pi-hc.subagent.models/thinkingLevels/contextWindow 已不再读取）。',
    'Pi harness 必填 models + thinkingLevels + 可选 contextWindow；外部 harness 只支持可选 models，启动命令来自 harness 插件，thinking/contextWindow 不适用。',
    '保存位置: 默认系统级 <agentDir>/settings.json；若当前项目受信任且 .pi/settings.json 已定义 pi-hc.subagent，则写入项目覆盖层。保存后自动重新加载立即生效。',
  ].join('\n');
}

export function formatPolicyStatus(
  settings: unknown,
  opts: {
    cwd: string;
    projectTrusted: boolean;
    env?: NodeJS.ProcessEnv;
    systemSettingsPath?: string;
    harnessId?: string;
  },
): string {
  const parsed = parseSubagentSettings(settings);
  const systemPath = opts.systemSettingsPath ?? subagentSettingsPath(opts.env);
  const projectPath = projectSettingsPath(opts.cwd);
  const target = resolvePolicyWriteTarget({
    cwd: opts.cwd,
    projectTrusted: opts.projectTrusted,
    env: opts.env,
    systemSettingsPath: opts.systemSettingsPath,
  });
  const lines: string[] = [];
  const targetHarness = opts.harnessId;
  if (!parsed.ok) {
    if (parsed.kind === 'unconfigured') {
      if (targetHarness && targetHarness !== PI_HARNESS_ID) {
        lines.push(`pi-hc.subagent 策略未配置；harness "${targetHarness}" 未配置（可选，使用 harness 插件默认启动）。运行 /pi-hc-settings 配置。`);
      } else {
        lines.push('pi-hc.subagent 策略未配置。运行 /pi-hc-settings 配置。');
      }
    } else {
      lines.push(`pi-hc.subagent 策略无效: ${parsed.error}。运行 /pi-hc-settings 重新配置（新格式按 harness 配置）。`);
    }
  } else if (targetHarness) {
    if (targetHarness === PI_HARNESS_ID) {
      if (parsed.settings.pi) {
        lines.push(`pi-hc.subagent.harnesses.pi 策略（有效）:\n${formatPolicyLines(PI_HARNESS_ID, parsed.settings.pi)}`);
      } else {
        lines.push('pi-hc.subagent.harnesses.pi 策略未配置（必填）。运行 /pi-hc-settings 交互式配置。');
      }
    } else {
      const policy = parsed.settings.external[targetHarness];
      if (policy) {
        lines.push(`pi-hc.subagent.harnesses.${targetHarness} 策略（有效）:\n${formatPolicyLines(targetHarness, policy)}`);
      } else {
        lines.push(`pi-hc.subagent.harnesses.${targetHarness} 未配置（可选；未配置时使用 harness 插件启动命令，显式 model 会被拒绝）。`);
      }
    }
  } else {
    lines.push('pi-hc.subagent 策略（按 harness）:');
    if (parsed.settings.pi) {
      lines.push('  pi:');
      for (const line of formatPolicyLines(PI_HARNESS_ID, parsed.settings.pi).split('\n')) lines.push(`    ${line}`);
    } else {
      lines.push('  pi: 未配置（必填）');
    }
    const externalIds = Object.keys(parsed.settings.external).sort();
    for (const id of externalIds) {
      lines.push(`  ${id}:`);
      for (const line of formatPolicyLines(id, parsed.settings.external[id]!).split('\n')) lines.push(`    ${line}`);
    }
    if (externalIds.length === 0) lines.push('  （尚无外部 harness 策略；可选，启动命令来自 harness 插件）');
  }
  lines.push(`系统设置: ${systemPath}`);
  lines.push(`项目覆盖: ${projectPath}${opts.projectTrusted ? '' : '（项目未信任时忽略）'}`);
  lines.push(`当前写入位置: ${target.path}（${target.scope === 'project' ? '项目级覆盖' : '系统级'}）`);
  return lines.join('\n');
}

export function formatHarnessesList(settings: unknown, harnesses: readonly HarnessDefinition[]): string {
  const parsed = parseSubagentSettings(settings);
  const lines = ['可用 harness（Pi + harness 插件）:'];
  for (const harness of harnesses) {
    const role = harness.kind === 'pi' ? '一等公民' : '二等公民';
    let state: string;
    if (parsed.ok) {
      if (harness.kind === 'pi') {
        state = parsed.settings.pi
          ? formatPolicyLines(PI_HARNESS_ID, parsed.settings.pi).split('\n').join(' · ')
          : '未配置（必填）';
      } else {
        const policy = parsed.settings.external[harness.id];
        state = policy
          ? formatPolicyLines(harness.id, policy)
          : harness.supportsModel
            ? '未配置（可选，使用 harness 插件默认启动）'
            : '未配置（不支持模型配置，直接使用 harness 插件 run）';
      }
    } else if (parsed.kind === 'unconfigured') {
      state = harness.kind === 'pi' ? '未配置（必填）' : '未配置（可选）';
    } else {
      state = `策略无效: ${parsed.error}`;
    }
    lines.push(`  ${harness.id} — ${harness.name} [${role}${harness.supportsModel ? '' : ', 无模型配置'}]: ${state}`);
  }
  return lines.join('\n');
}

/** TUI component adapter for the pure wizard state machine (keeps cursor state in place). */
async function runWizardWithHost(
  ctx: ExtensionCommandContext,
  initial: PolicyWizardState,
): Promise<PolicyWizardOutcome> {
  return await ctx.ui.custom<PolicyWizardOutcome>((tui, theme, keybindings, done) => {
    let state = initial;
    let cachedWidth: number | undefined;
    let cachedLines: string[] | undefined;
    const invalidate = (): void => {
      cachedWidth = undefined;
      cachedLines = undefined;
    };
    const eventFromInput = (data: string): PolicyWizardEvent | null => {
      if (keybindings.matches(data, 'tui.select.up')) return { type: 'up' };
      if (keybindings.matches(data, 'tui.select.down')) return { type: 'down' };
      if (keybindings.matches(data, 'tui.select.pageUp')) return { type: 'pageUp' };
      if (keybindings.matches(data, 'tui.select.pageDown')) return { type: 'pageDown' };
      if (keybindings.matches(data, 'tui.select.confirm')) return { type: 'confirm' };
      if (keybindings.matches(data, 'tui.select.cancel')) return { type: 'cancel' };
      if (keybindings.matches(data, 'tui.editor.deleteCharBackward') || data === '\x7f' || data === '\b') {
        return { type: 'backspace' };
      }
      if (data.length > 0 && !data.startsWith('\x1b')) return { type: 'text', data };
      return null;
    };
    return {
      render(width: number): string[] {
        if (cachedLines && cachedWidth === width) return cachedLines;
        cachedWidth = width;
        cachedLines = renderPolicyWizard(state).map((line, index) => {
          const styled = line.startsWith('提示:')
            ? theme.fg('dim', line)
            : line.startsWith('error:')
              ? theme.fg('error', line)
              : index === 0
                ? theme.fg('accent', line)
                : line;
          return truncateStyled(styled, width);
        });
        return cachedLines;
      },
      handleInput(data: string): void {
        const event = eventFromInput(data);
        if (!event) return;
        const step = reducePolicyWizard(state, event);
        state = step.state;
        if (step.outcome) {
          done(step.outcome);
          return;
        }
        invalidate();
        tui.requestRender();
      },
      invalidate,
    };
  }, { blocked: { kind: 'question', message: 'pi-hc-settings' } });
}

function deleteConfirm(harnessId: string | null): { title: string; message: string } {
  if (harnessId === null) {
    return {
      title: '删除全部 pi-hc.subagent 策略？',
      message: '删除后 hc_agent spawn/fork/resume 会因各 harness 策略未配置而被拒绝。',
    };
  }
  if (harnessId === PI_HARNESS_ID) {
    return {
      title: '删除 harness "pi" 的 pi-hc.subagent 策略？',
      message: '删除后 hc_agent spawn/fork/resume（Pi harness）会因策略未配置而被拒绝。',
    };
  }
  return {
    title: `删除 harness "${harnessId}" 的 pi-hc.subagent 策略？`,
    message: `删除后 "${harnessId}" 将直接使用 harness 插件的启动命令，显式 model 会被拒绝。`,
  };
}

function statusText(deps: SubagentPolicyCommandDeps, ctx: PolicyCommandContext, harnessId?: string): string {
  return formatPolicyStatus(deps.getSettings(), {
    cwd: ctx.cwd,
    projectTrusted: ctx.projectTrusted,
    env: deps.env,
    systemSettingsPath: deps.systemSettingsPath,
    ...(harnessId !== undefined ? { harnessId } : {}),
  });
}

function harnessesFromDeps(deps: SubagentPolicyCommandDeps, cwd: string): { ok: true; harnesses: HarnessDefinition[] } | { ok: false; error: string } {
  if (deps.harnesses) return { ok: true, harnesses: [...deps.harnesses] };
  const listed = listHarnesses({ settings: deps.getSettings(), env: deps.env, cwd });
  if (!listed.ok) return { ok: false, error: listed.error };
  return { ok: true, harnesses: listed.harnesses };
}

function resolveHarnessFromDeps(
  deps: SubagentPolicyCommandDeps,
  harnessId: string,
  cwd: string,
): { ok: true; harness: HarnessDefinition } | { ok: false; error: string } {
  if (deps.harnesses) {
    const match = deps.harnesses.find((harness) => harness.id === harnessId);
    if (match) return { ok: true, harness: match };
    return { ok: false, error: `unknown harness "${harnessId}"; available: ${deps.harnesses.map((harness) => harness.id).join(', ')}` };
  }
  return resolveHarness(harnessId, { settings: deps.getSettings(), env: deps.env, cwd });
}

async function persistPolicy(
  deps: SubagentPolicyCommandDeps,
  ctx: PolicyCommandContext,
  harnessId: string | null,
  policy: HarnessPolicy | null,
): Promise<void> {
  const target = resolvePolicyWriteTarget({
    cwd: ctx.cwd,
    projectTrusted: ctx.projectTrusted,
    env: deps.env,
    systemSettingsPath: deps.systemSettingsPath,
  });
  writePolicySettingsFile(target.path, harnessId, policy);
  let header: string;
  if (policy === null) {
    header = harnessId === null
      ? '已清除 pi-hc.subagent 策略'
      : `已清除 harness "${harnessId}" 的 pi-hc.subagent 策略`;
  } else {
    header = `已保存 harness "${harnessId}" 的 pi-hc.subagent 策略:\n${formatPolicyLines(harnessId!, policy)}`;
  }
  ctx.ui.notify(`${header}\n位置: ${target.path}（${target.scope === 'project' ? '项目级覆盖' : '系统级'}）`, 'info');
  if (!ctx.reload) {
    if (ctx.hasUI) ctx.ui.notify('运行 /reload 使配置生效。', 'warning');
    return;
  }
  try {
    await ctx.reload();
  } catch (error) {
    ctx.ui.notify(`策略已保存，但自动重载失败: ${(error as Error).message}。请运行 /reload 使配置生效。`, 'warning');
  }
}

export function mergePiPolicyPatch(base: SubagentPolicy | undefined, patch: PolicyPatch): SubagentPolicy {
  return {
    models: patch.models ?? base?.models ?? [],
    thinkingLevels: patch.thinkingLevels ?? base?.thinkingLevels ?? [],
    contextWindow: patch.contextWindow !== undefined
      ? patch.contextWindow
      : base?.contextWindow ?? null,
  };
}

async function applyPolicyPatch(
  deps: SubagentPolicyCommandDeps,
  ctx: PolicyCommandContext,
  harnessId: string,
  patch: PolicyPatch,
): Promise<void> {
  const parsed = parseSubagentSettings(deps.getSettings());
  if (harnessId === PI_HARNESS_ID) {
    const base = parsed.ok && parsed.settings.pi ? parsed.settings.pi : undefined;
    const next = mergePiPolicyPatch(base, patch);
    const validation = parseSubagentSettings({ 'pi-hc': { subagent: { harnesses: { pi: policySettingsSection(PI_HARNESS_ID, next) } } } });
    if (!validation.ok || !validation.settings.pi) {
      const reason = !validation.ok && validation.kind === 'invalid' ? validation.error : 'policy is incomplete';
      ctx.ui.notify(
        `无法保存策略: ${reason}。`
        + ' 请先运行 /pi-hc-settings 交互式配置，或用 /pi-hc-settings set harness=pi model=<id> thinking=<off..max> [context=<tokens|none>]。',
        'error',
      );
      return;
    }
    await persistPolicy(deps, ctx, PI_HARNESS_ID, validation.settings.pi);
    return;
  }

  const resolved = resolveHarnessFromDeps(deps, harnessId, ctx.cwd);
  if (!resolved.ok) {
    ctx.ui.notify(resolved.error, 'error');
    return;
  }
  const harness = resolved.harness;
  if (!harness.supportsModel) {
    ctx.ui.notify(`harness "${harness.id}" 不支持模型配置（由 harness 插件决定）；请直接使用 hc_agent harness="${harness.id}"。`, 'error');
    return;
  }
  if (patch.thinkingLevels !== undefined || patch.contextWindow !== undefined) {
    ctx.ui.notify(`harness "${harness.id}" 仅支持 models；thinking/contextWindow 仅适用于 pi harness。`, 'error');
    return;
  }
  const base = parsed.ok && parsed.settings.external[harnessId]
    ? parsed.settings.external[harnessId]
    : draftExternalPolicyFromSettings(deps.getSettings(), harnessId);
  const next: ExternalSubagentPolicy = { models: patch.models ?? base.models };
  if (next.models.length === 0) {
    ctx.ui.notify(`无法保存策略: pi-hc.subagent.harnesses.${harnessId}.models must be a non-empty array of model ids。`, 'error');
    return;
  }
  const validation = parseSubagentSettings({
    'pi-hc': { subagent: { harnesses: { [harnessId]: policySettingsSection(harnessId, next) } } },
  });
  if (!validation.ok || !validation.settings.external[harnessId]) {
    const reason = !validation.ok && validation.kind === 'invalid' ? validation.error : 'policy is incomplete';
    ctx.ui.notify(`无法保存策略: ${reason}。`, 'error');
    return;
  }
  await persistPolicy(deps, ctx, harnessId, validation.settings.external[harnessId]);
}

async function runInteractivePolicyWizard(
  deps: SubagentPolicyCommandDeps,
  ctx: PolicyCommandContext,
  opts: { initialHarness?: string } = {},
): Promise<void> {
  if (!ctx.hasUI || !ctx.runWizard) {
    ctx.ui.notify(statusText(deps, ctx, opts.initialHarness), 'info');
    return;
  }
  const listed = harnessesFromDeps(deps, ctx.cwd);
  if (!listed.ok) {
    ctx.ui.notify(listed.error, 'error');
    return;
  }
  const modelLists = new Map<string, string[]>();
  await Promise.all(listed.harnesses.map(async (harness) => {
    if (harness.kind === PI_HARNESS_ID) {
      modelLists.set(harness.id, ctx.availableModels ?? []);
    } else if (harness.supportsModel) {
      const models = deps.listModels
        ? await deps.listModels(harness)
        : await discoverHarnessModels(harness, { env: deps.env });
      modelLists.set(harness.id, models);
    } else {
      modelLists.set(harness.id, []);
    }
  }));
  const settings = deps.getSettings();
  const drafts: Record<string, PolicyWizardDraft> = {};
  for (const harness of listed.harnesses) {
    drafts[harness.id] = harness.kind === PI_HARNESS_ID
      ? draftPiPolicyFromSettings(settings)
      : draftExternalPolicyFromSettings(settings, harness.id);
  }
  const wizardHarnesses: PolicyWizardHarness[] = listed.harnesses.map((harness) => ({
    id: harness.id,
    name: harness.name,
    kind: harness.kind,
    supportsModel: harness.supportsModel,
    availableModels: modelLists.get(harness.id) ?? [],
  }));
  const initialHarness = opts.initialHarness && listed.harnesses.some((harness) => harness.id === opts.initialHarness)
    ? opts.initialHarness
    : (listed.harnesses.some((harness) => harness.id === PI_HARNESS_ID)
      ? PI_HARNESS_ID
      : listed.harnesses[0]!.id);
  const initialState = (): PolicyWizardState => createPolicyWizardState({
    harnesses: wizardHarnesses,
    activeHarness: initialHarness,
    drafts,
  });
  let outcome = await ctx.runWizard(initialState());
  while (outcome.kind === 'delete') {
    const confirm = deleteConfirm(outcome.harnessId);
    if (!ctx.hasUI || !(await ctx.ui.confirm(confirm.title, confirm.message))) {
      outcome = await ctx.runWizard(initialState());
      continue;
    }
    await persistPolicy(deps, ctx, outcome.harnessId, null);
    return;
  }
  if (outcome.kind === 'save') await persistPolicy(deps, ctx, outcome.harnessId, outcome.policy);
}

export async function runSubagentPolicyCommand(
  deps: SubagentPolicyCommandDeps,
  args: string,
  ctx: PolicyCommandContext,
): Promise<void> {
  const parsed = parsePolicyCommandArgs(args);
  try {
    if (parsed.kind === 'help') {
      ctx.ui.notify(commandHelpText(), 'info');
      return;
    }
    if (parsed.kind === 'invalid') {
      ctx.ui.notify(parsed.error, 'error');
      return;
    }
    if (parsed.kind === 'harnesses') {
      const listed = harnessesFromDeps(deps, ctx.cwd);
      if (!listed.ok) {
        ctx.ui.notify(listed.error, 'error');
        return;
      }
      ctx.ui.notify(formatHarnessesList(deps.getSettings(), listed.harnesses), 'info');
      return;
    }
    if (parsed.kind === 'show') {
      if (parsed.harness && parsed.harness !== PI_HARNESS_ID) {
        const resolved = resolveHarnessFromDeps(deps, parsed.harness, ctx.cwd);
        if (!resolved.ok) {
          ctx.ui.notify(resolved.error, 'error');
          return;
        }
      }
      ctx.ui.notify(statusText(deps, ctx, parsed.harness), 'info');
      return;
    }
    if (parsed.kind === 'reset') {
      if (parsed.harness && parsed.harness !== PI_HARNESS_ID) {
        const resolved = resolveHarnessFromDeps(deps, parsed.harness, ctx.cwd);
        if (!resolved.ok) {
          ctx.ui.notify(resolved.error, 'error');
          return;
        }
      }
      const confirm = deleteConfirm(parsed.harness ?? null);
      if (ctx.hasUI && !(await ctx.ui.confirm(confirm.title, confirm.message))) {
        ctx.ui.notify('已取消', 'info');
        return;
      }
      await persistPolicy(deps, ctx, parsed.harness ?? null, null);
      return;
    }
    if (parsed.kind === 'interactive') {
      await runInteractivePolicyWizard(deps, ctx, parsed.harness ? { initialHarness: parsed.harness } : {});
      return;
    }
    await applyPolicyPatch(deps, ctx, parsed.harness, parsed.patch);
  } catch (error) {
    ctx.ui.notify(`pi-hc-settings: ${(error as Error).message}`, 'error');
  }
}

type ModelLike = { provider?: unknown; id?: unknown };

function modelIdOf(model: ModelLike | undefined): string | null {
  if (!model) return null;
  const provider = typeof model.provider === 'string' ? model.provider : '';
  const id = typeof model.id === 'string' ? model.id : '';
  if (!id) return null;
  return provider ? `${provider}/${id}` : id;
}

/** Model list matching the built-in `/model` picker source: scoped models, else available models. */
export function availableModelIdsFromContext(ctx: unknown): string[] {
  const record = ctx as {
    scopedModels?: unknown;
    modelRegistry?: { getAvailable?: () => unknown };
  } | null | undefined;
  if (!record) return [];
  const ids = new Set<string>();
  if (Array.isArray(record.scopedModels)) {
    for (const entry of record.scopedModels) {
      const raw = entry && typeof entry === 'object' ? (entry as { model?: unknown }).model : entry;
      const id = modelIdOf(raw && typeof raw === 'object' ? raw as ModelLike : undefined);
      if (id) ids.add(id);
    }
  }
  if (ids.size === 0 && typeof record.modelRegistry?.getAvailable === 'function') {
    const list = record.modelRegistry.getAvailable();
    if (Array.isArray(list)) {
      for (const raw of list) {
        const id = modelIdOf(raw && typeof raw === 'object' ? raw as ModelLike : undefined);
        if (id) ids.add(id);
      }
    }
  }
  return [...ids].sort();
}

function contextFromHost(ctx: ExtensionCommandContext): PolicyCommandContext {
  return {
    cwd: ctx.cwd,
    hasUI: ctx.hasUI,
    ui: ctx.ui,
    projectTrusted: typeof ctx.isProjectTrusted === 'function' ? ctx.isProjectTrusted() : false,
    availableModels: availableModelIdsFromContext(ctx),
    reload: typeof ctx.reload === 'function' ? () => ctx.reload() : undefined,
    runWizard: typeof ctx.ui.custom === 'function' ? (state) => runWizardWithHost(ctx, state) : undefined,
  };
}

export function completePolicyCommandArgs(prefix: string): Array<{ value: string; label: string; description?: string }> | null {
  if (prefix.includes(' ')) return null;
  const query = prefix.trim().toLowerCase();
  const items = [
    { value: 'harnesses', label: 'harnesses', description: 'List available harnesses (Pi + harness plugins) and policy status' },
    { value: 'show', label: 'show', description: 'Show per-harness pi-hc.subagent policy (show [harness] --harness <id>)' },
    { value: 'model', label: 'model', description: 'Allow a single model: model <provider/model> [--harness <id>]' },
    { value: 'models', label: 'models', description: 'Replace allowed models: models <provider/model,...> [--harness <id>]' },
    { value: 'thinking', label: 'thinking', description: 'Set Pi max thinking strength: thinking <level> (all below allowed)' },
    { value: 'context', label: 'context', description: 'Set Pi contextWindow tokens or none: context <tokens|none>' },
    { value: 'set', label: 'set', description: 'Set fields: set [harness=<id>] model=<id> [thinking=<level>] [context=<tokens|none>]' },
    { value: 'reset', label: 'reset', description: 'Remove one harness policy (or all when harness is omitted)' },
    { value: 'help', label: 'help', description: 'Show command help' },
  ];
  const filtered = items.filter((item) => item.value.startsWith(query));
  return filtered.length > 0 ? filtered : null;
}

export function registerSubagentPolicyCommand(
  pi: Pick<ExtensionAPI, 'registerCommand'> & { getSettings?: () => unknown },
  deps: Omit<SubagentPolicyCommandDeps, 'getSettings'> = {},
): void {
  const handler = async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
    await runSubagentPolicyCommand(
      { ...deps, getSettings: () => pi.getSettings?.() },
      args,
      contextFromHost(ctx),
    );
  };
  const options = {
    description: 'pi-hc subagent settings: per-harness models; Pi thinking ceiling and context window',
    getArgumentCompletions: completePolicyCommandArgs,
    handler,
  };
  pi.registerCommand(SUBAGENT_POLICY_COMMAND, { ...options });
}
