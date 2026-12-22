/**
 * `/pi-hc-settings` slash command: configure the `pi-hc.subagent` allowlist from Pi's input box
 * (models, thinking strength ceiling, contextWindow) instead of hand-editing settings files.
 * Persisting is delegated to `subagent-policy-store.ts`; the interactive screen state machine
 * lives in the pure `subagent-policy-ui.ts` module and this file only adapts Pi's TUI/command
 * context to it.
 */
import type { ExtensionAPI, ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { truncateStyled } from './ansi-text.ts';
import {
  formatThinkingAllowlist,
  parseContextWindowInput,
  parseModelIdList,
  parseSubagentPolicySettings,
  parseThinkingCeilingInput,
  subagentSettingsPath,
  thinkingLevelsUpTo,
  type SubagentPolicy,
} from './subagent-policy.ts';
import {
  draftPolicyFromSettings,
  policySettingsSection,
  projectSettingsPath,
  resolvePolicyWriteTarget,
  writePolicySettingsFile,
} from './subagent-policy-store.ts';
import {
  createPolicyWizardState,
  reducePolicyWizard,
  renderPolicyWizard,
  type PolicyWizardEvent,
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
}

export interface PolicyPatch {
  models?: string[];
  thinkingLevels?: ThinkingLevel[];
  contextWindow?: number | null;
}

export type ParsedPolicyCommand =
  | { kind: 'interactive' }
  | { kind: 'show' }
  | { kind: 'help' }
  | { kind: 'reset' }
  | { kind: 'set'; patch: PolicyPatch }
  | { kind: 'invalid'; error: string };

function requireModelList(raw: string): { ok: true; models: string[] } | { ok: false; error: string } {
  const models = parseModelIdList(raw);
  return models.length > 0
    ? { ok: true, models }
    : { ok: false, error: 'expected at least one provider/model id' };
}

function parseAssignmentPatch(raw: string): PolicyPatch | { error: string } {
  const patch: PolicyPatch = {};
  for (const token of raw.split(/\s+/).filter(Boolean)) {
    const eq = token.indexOf('=');
    if (eq <= 0 || eq === token.length - 1) {
      return { error: `expected key=value assignment; got "${token}"` };
    }
    const key = token.slice(0, eq).toLowerCase();
    const value = token.slice(eq + 1);
    if (key === 'models' || key === 'model') {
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
      return { error: `unknown setting "${key}"; expected model/models, thinking or context` };
    }
  }
  if (Object.keys(patch).length === 0) return { error: 'expected key=value assignments' };
  return patch;
}

export function parsePolicyCommandArgs(args: string): ParsedPolicyCommand {
  const tokens = args.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return { kind: 'interactive' };
  const head = tokens[0]!.toLowerCase();
  const rest = tokens.slice(1).join(' ').trim();
  if (head === 'help' || head === '-h' || head === '--help') return { kind: 'help' };
  if (head === 'show' || head === 'status') return { kind: 'show' };
  if (head === 'reset' || head === 'clear' || head === 'remove' || head === 'delete') return { kind: 'reset' };

  if (head === 'model' || head === 'models') {
    const parsed = requireModelList(rest);
    if (!parsed.ok) return { kind: 'invalid', error: parsed.error };
    if (head === 'model' && parsed.models.length !== 1) {
      return { kind: 'invalid', error: 'model expects exactly one provider/model id; use "models <a,b>" for several' };
    }
    return { kind: 'set', patch: { models: parsed.models } };
  }
  if (head === 'thinking' || head === 'thinkinglevels') {
    const parsed = parseThinkingCeilingInput(rest);
    if (!parsed.ok) return { kind: 'invalid', error: parsed.error };
    return { kind: 'set', patch: { thinkingLevels: thinkingLevelsUpTo(parsed.ceiling) } };
  }
  if (head === 'context' || head === 'contextwindow') {
    const parsed = parseContextWindowInput(rest);
    if (!parsed.ok) return { kind: 'invalid', error: parsed.error };
    return { kind: 'set', patch: { contextWindow: parsed.value } };
  }
  if (head === 'set') {
    if (!rest) {
      return {
        kind: 'invalid',
        error: 'usage: /pi-hc-settings set model=<provider/model> thinking=<off..max> [context=<tokens|none>]',
      };
    }
    const patch = parseAssignmentPatch(rest);
    if ('error' in patch) return { kind: 'invalid', error: patch.error };
    return { kind: 'set', patch };
  }
  return { kind: 'invalid', error: `unknown pi-hc-settings action "${tokens[0]}"; run /pi-hc-settings help` };
}

export function formatPolicyLines(policy: SubagentPolicy): string {
  return [
    `model: ${policy.models.join(', ')}`,
    `thinking: ${formatThinkingAllowlist(policy.thinkingLevels)}`,
    `contextWindow: ${policy.contextWindow === null ? '不限制' : String(policy.contextWindow)}`,
  ].join('\n');
}

export function commandHelpText(): string {
  return [
    '/pi-hc-settings — 配置 pi-hc.subagent 子代理设置（交互式选择类似 /model）',
    '',
    '用法:',
    '  /pi-hc-settings                        交互式设置 model / thinking / contextWindow',
    '  /pi-hc-settings show                   查看当前生效策略与配置路径',
    '  /pi-hc-settings model <provider/model> 只允许一个模型（保留已有 thinking / contextWindow）',
    '  /pi-hc-settings models <a,b,...>       替换允许的模型列表',
    '  /pi-hc-settings thinking <level>       设置强度上限（off/minimal/low/medium/high/xhigh/max），该等级及以下都允许',
    '  /pi-hc-settings context <tokens|none>  设置上下文窗口上限/默认（none 不限制）',
    '  /pi-hc-settings set model=<id> thinking=<level> [context=<tokens|none>]',
    '  /pi-hc-settings reset                  删除 pi-hc.subagent 策略',
    '  /pi-hc-settings help                   显示本帮助',
    '',
    '保存位置: 默认系统级 <agentDir>/settings.json；若当前项目受信任且 .pi/settings.json 已定义 pi-hc.subagent，则写入项目覆盖层。保存后自动重新加载立即生效。',
  ].join('\n');
}

export function formatPolicyStatus(
  settings: unknown,
  opts: { cwd: string; projectTrusted: boolean; env?: NodeJS.ProcessEnv; systemSettingsPath?: string },
): string {
  const parsed = parseSubagentPolicySettings(settings);
  const systemPath = opts.systemSettingsPath ?? subagentSettingsPath(opts.env);
  const projectPath = projectSettingsPath(opts.cwd);
  const target = resolvePolicyWriteTarget({
    cwd: opts.cwd,
    projectTrusted: opts.projectTrusted,
    env: opts.env,
    systemSettingsPath: opts.systemSettingsPath,
  });
  const lines: string[] = [];
  if (parsed.ok) {
    lines.push('pi-hc.subagent 策略（有效）:', formatPolicyLines(parsed.policy));
  } else if (parsed.kind === 'unconfigured') {
    lines.push('pi-hc.subagent 策略未配置。运行 /pi-hc-settings 交互式配置。');
  } else {
    lines.push(`pi-hc.subagent 策略无效: ${parsed.error}。运行 /pi-hc-settings 重新配置。`);
  }
  lines.push(`系统设置: ${systemPath}`);
  lines.push(`项目覆盖: ${projectPath}${opts.projectTrusted ? '' : '（项目未信任时忽略）'}`);
  lines.push(`当前写入位置: ${target.path}（${target.scope === 'project' ? '项目级覆盖' : '系统级'}）`);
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

const DELETE_POLICY_CONFIRM = {
  title: '删除 pi-hc.subagent 策略？',
  message: '删除后 hc_agent spawn/fork/resume 会因策略未配置而被拒绝。',
} as const;

function statusText(deps: SubagentPolicyCommandDeps, ctx: PolicyCommandContext): string {
  return formatPolicyStatus(deps.getSettings(), {
    cwd: ctx.cwd,
    projectTrusted: ctx.projectTrusted,
    env: deps.env,
    systemSettingsPath: deps.systemSettingsPath,
  });
}

async function confirmDeletePolicy(ctx: PolicyCommandContext): Promise<boolean> {
  return await ctx.ui.confirm(DELETE_POLICY_CONFIRM.title, DELETE_POLICY_CONFIRM.message);
}

async function persistPolicy(
  deps: SubagentPolicyCommandDeps,
  ctx: PolicyCommandContext,
  policy: SubagentPolicy | null,
): Promise<void> {
  const target = resolvePolicyWriteTarget({
    cwd: ctx.cwd,
    projectTrusted: ctx.projectTrusted,
    env: deps.env,
    systemSettingsPath: deps.systemSettingsPath,
  });
  writePolicySettingsFile(target.path, policy);
  const header = policy === null
    ? '已清除 pi-hc.subagent 策略'
    : `已保存 pi-hc.subagent 策略:\n${formatPolicyLines(policy)}`;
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

function mergePolicyPatch(base: SubagentPolicy | undefined, patch: PolicyPatch): SubagentPolicy {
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
  effective: ReturnType<typeof parseSubagentPolicySettings>,
  patch: PolicyPatch,
): Promise<void> {
  const next = mergePolicyPatch(effective.ok ? effective.policy : undefined, patch);
  const validation = parseSubagentPolicySettings({ 'pi-hc': { subagent: policySettingsSection(next) } });
  if (!validation.ok) {
    const reason = validation.kind === 'invalid' ? validation.error : 'policy is incomplete';
    ctx.ui.notify(
      `无法保存策略: ${reason}。`
      + ' 请先运行 /pi-hc-settings 交互式配置，或用 /pi-hc-settings set model=<id> thinking=<off..max> [context=<tokens|none>]。',
      'error',
    );
    return;
  }
  await persistPolicy(deps, ctx, validation.policy);
}

async function runInteractivePolicyWizard(
  deps: SubagentPolicyCommandDeps,
  ctx: PolicyCommandContext,
  effective: ReturnType<typeof parseSubagentPolicySettings>,
): Promise<void> {
  if (!ctx.hasUI || !ctx.runWizard) {
    ctx.ui.notify(statusText(deps, ctx), 'info');
    return;
  }
  const draft = effective.ok ? effective.policy : draftPolicyFromSettings(deps.getSettings());
  const initialState = (): PolicyWizardState => createPolicyWizardState(draft, ctx.availableModels ?? []);
  let outcome = await ctx.runWizard(initialState());
  while (outcome.kind === 'delete') {
    if (!ctx.hasUI || !(await confirmDeletePolicy(ctx))) {
      outcome = await ctx.runWizard(initialState());
      continue;
    }
    await persistPolicy(deps, ctx, null);
    return;
  }
  if (outcome.kind === 'save') await persistPolicy(deps, ctx, outcome.policy);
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
    if (parsed.kind === 'show') {
      ctx.ui.notify(statusText(deps, ctx), 'info');
      return;
    }
    if (parsed.kind === 'invalid') {
      ctx.ui.notify(parsed.error, 'error');
      return;
    }
    if (parsed.kind === 'reset') {
      if (ctx.hasUI && !(await confirmDeletePolicy(ctx))) {
        ctx.ui.notify('已取消', 'info');
        return;
      }
      await persistPolicy(deps, ctx, null);
      return;
    }
    const effective = parseSubagentPolicySettings(deps.getSettings());
    if (parsed.kind === 'interactive') {
      await runInteractivePolicyWizard(deps, ctx, effective);
      return;
    }
    await applyPolicyPatch(deps, ctx, effective, parsed.patch);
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
    { value: 'show', label: 'show', description: 'Show the effective pi-hc.subagent policy' },
    { value: 'model', label: 'model', description: 'Allow a single model: model <provider/model>' },
    { value: 'models', label: 'models', description: 'Replace allowed models: models <provider/model,...>' },
    { value: 'thinking', label: 'thinking', description: 'Set max thinking strength: thinking <level> (all below allowed)' },
    { value: 'context', label: 'context', description: 'Set contextWindow tokens or none: context <tokens|none>' },
    { value: 'set', label: 'set', description: 'Set fields: set model=<id> thinking=<level> [context=<tokens|none>]' },
    { value: 'reset', label: 'reset', description: 'Remove the pi-hc.subagent policy' },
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
    description: 'pi-hc subagent settings: allowlisted model, thinking strength ceiling, context window',
    getArgumentCompletions: completePolicyCommandArgs,
    handler,
  };
  pi.registerCommand(SUBAGENT_POLICY_COMMAND, { ...options });
}
