/**
 * Pure state machine for the `/pi-hc-settings` interactive per-harness subagent policy editor.
 *
 * State (screen, active harness, per-harness drafts, per-screen cursors, input buffers) is
 * updated by `reducePolicyWizard`; the TUI adapter in `subagent-policy-command.ts` only renders
 * lines and translates key bindings. Cursors live per screen/harness so toggling a model or
 * returning from a sub-screen never resets the pointer to the top of the list.
 */
import type { HarnessKind } from './harness.ts';
import {
  formatThinkingAllowlist,
  highestThinkingLevel,
  parseContextWindowInput,
  parseModelIdList,
  thinkingLevelsUpTo,
  type ExternalSubagentPolicy,
  type SubagentPolicy,
} from './subagent-policy.ts';
import { THINKING_LEVELS } from './thinking.ts';

export type PolicyWizardScreen = 'main' | 'harness' | 'model' | 'model-input' | 'thinking' | 'context';

export interface PolicyWizardHarness {
  id: string;
  name: string;
  kind: HarnessKind;
  supportsModel: boolean;
  availableModels: readonly string[];
}

export type PolicyWizardDraft = SubagentPolicy | ExternalSubagentPolicy;

export interface PolicyWizardInit {
  harnesses: readonly PolicyWizardHarness[];
  activeHarness?: string;
  drafts: Record<string, PolicyWizardDraft>;
}

export interface PolicyWizardState {
  screen: PolicyWizardScreen;
  harnesses: PolicyWizardHarness[];
  activeHarness: string;
  drafts: Record<string, PolicyWizardDraft>;
  /** Main menu cursor (retained when sub-screens return). */
  mainCursor: number;
  /** Harness picker cursor. */
  harnessCursor: number;
  /** Model list cursor per harness; index `options.length` is the manual-entry row. */
  modelCursors: Record<string, number>;
  /** Thinking ceiling cursor per Pi harness (in THINKING_LEVELS). */
  thinkingCursors: Record<string, number>;
  contextInput: string;
  modelInput: string;
  error: string | null;
}

export type PolicyWizardEvent =
  | { type: 'up' }
  | { type: 'down' }
  | { type: 'pageUp' }
  | { type: 'pageDown' }
  | { type: 'confirm' }
  | { type: 'cancel' }
  | { type: 'backspace' }
  | { type: 'text'; data: string };

export type PolicyWizardOutcome =
  | { kind: 'save'; harnessId: string; policy: PolicyWizardDraft }
  | { kind: 'delete'; harnessId: string }
  | { kind: 'cancel' };

export interface PolicyWizardStep {
  state: PolicyWizardState;
  outcome?: PolicyWizardOutcome;
}

export type PolicyWizardMainItemId = 'harness' | 'model' | 'thinking' | 'context' | 'save' | 'delete' | 'cancel';

export interface PolicyWizardMainItem {
  id: PolicyWizardMainItemId;
  label: string;
}

const MODEL_PAGE_SIZE = 8;
const WIZARD_VISIBLE_ROWS = 10;

function isPiHarness(harness: Pick<PolicyWizardHarness, 'kind'>): boolean {
  return harness.kind === 'pi';
}

function defaultDraftFor(harness: Pick<PolicyWizardHarness, 'kind'>): PolicyWizardDraft {
  return isPiHarness(harness)
    ? { models: [], thinkingLevels: ['low', 'medium', 'high'], contextWindow: null }
    : { models: [] };
}

function cloneDraftFor(harness: Pick<PolicyWizardHarness, 'kind'>, policy: PolicyWizardDraft): PolicyWizardDraft {
  if (isPiHarness(harness)) {
    const pi = policy as SubagentPolicy;
    return {
      models: [...pi.models],
      thinkingLevels: [...pi.thinkingLevels],
      contextWindow: pi.contextWindow,
    };
  }
  const ext = policy as ExternalSubagentPolicy;
  return { models: [...ext.models] };
}

function activeHarnessDef(state: Pick<PolicyWizardState, 'harnesses' | 'activeHarness'>): PolicyWizardHarness {
  const found = state.harnesses.find((harness) => harness.id === state.activeHarness);
  if (found) return found;
  return state.harnesses[0] ?? { id: 'pi', name: 'Pi', kind: 'pi', supportsModel: true, availableModels: [] };
}

function harnessDef(state: PolicyWizardState, harnessId: string): PolicyWizardHarness {
  return state.harnesses.find((harness) => harness.id === harnessId)
    ?? { id: harnessId, name: harnessId, kind: 'external', supportsModel: false, availableModels: [] };
}

function activeDraft(state: Pick<PolicyWizardState, 'harnesses' | 'activeHarness' | 'drafts'>): PolicyWizardDraft {
  const harness = activeHarnessDef(state);
  return state.drafts[harness.id] ?? defaultDraftFor(harness);
}

function piDraftOf(state: PolicyWizardState, harnessId: string): SubagentPolicy {
  const harness = harnessDef(state, harnessId);
  const draft = state.drafts[harnessId] ?? defaultDraftFor(harness);
  return draft as SubagentPolicy;
}

/** Models selectable for the active harness: sorted union of discovered models and configured models. */
export function wizardModelOptions(
  state: Pick<PolicyWizardState, 'harnesses' | 'activeHarness' | 'drafts'>,
  harnessId?: string,
): string[] {
  const harness = harnessId ? harnessDef(state as PolicyWizardState, harnessId) : activeHarnessDef(state);
  const draft = state.drafts[harness.id] ?? defaultDraftFor(harness);
  return [...new Set([...harness.availableModels, ...draft.models])].sort();
}

export function policyWizardMainItems(state: Pick<PolicyWizardState, 'harnesses' | 'activeHarness' | 'drafts'>): PolicyWizardMainItem[] {
  const harness = activeHarnessDef(state);
  const draft = activeDraft(state);
  const models = draft.models.length > 0 ? draft.models.join(', ') : '(未设置)';
  const items: PolicyWizardMainItem[] = [
    { id: 'harness', label: `harness: ${harness.name} (${harness.id})` },
  ];
  if (harness.supportsModel) items.push({ id: 'model', label: `model: ${models}` });
  if (isPiHarness(harness)) {
    const pi = draft as SubagentPolicy;
    const thinking = formatThinkingAllowlist(pi.thinkingLevels);
    const context = pi.contextWindow === null ? '不限制' : String(pi.contextWindow);
    items.push({ id: 'thinking', label: `thinking: ${thinking}` });
    items.push({ id: 'context', label: `contextWindow: ${context}` });
  }
  if (harness.supportsModel) items.push({ id: 'save', label: '保存并应用' });
  items.push({ id: 'delete', label: '删除策略' });
  items.push({ id: 'cancel', label: '取消' });
  return items;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max));
}

export function createPolicyWizardState(init: PolicyWizardInit): PolicyWizardState {
  const harnesses = init.harnesses.map((harness) => ({
    ...harness,
    availableModels: [...new Set([...harness.availableModels, ...((init.drafts[harness.id]?.models) ?? [])])].sort(),
  }));
  if (harnesses.length === 0) {
    throw new Error('createPolicyWizardState requires at least one harness');
  }
  const active = harnesses.find((harness) => harness.id === init.activeHarness) ?? harnesses[0]!;
  const drafts: Record<string, PolicyWizardDraft> = {};
  for (const harness of harnesses) {
    drafts[harness.id] = cloneDraftFor(harness, init.drafts[harness.id] ?? defaultDraftFor(harness));
  }
  const modelCursors: Record<string, number> = {};
  const thinkingCursors: Record<string, number> = {};
  for (const harness of harnesses) {
    const options = [...new Set([...harness.availableModels, ...drafts[harness.id]!.models])].sort();
    const currentModel = options.findIndex((model) => drafts[harness.id]!.models.includes(model));
    modelCursors[harness.id] = currentModel >= 0 ? currentModel : 0;
    if (isPiHarness(harness)) {
      const ceiling = highestThinkingLevel((drafts[harness.id] as SubagentPolicy).thinkingLevels) ?? 'high';
      thinkingCursors[harness.id] = Math.max(0, THINKING_LEVELS.indexOf(ceiling));
    } else {
      thinkingCursors[harness.id] = 0;
    }
  }
  const activeDraft = drafts[active.id]!;
  return {
    screen: 'main',
    harnesses,
    activeHarness: active.id,
    drafts,
    mainCursor: 0,
    harnessCursor: harnesses.findIndex((harness) => harness.id === active.id),
    modelCursors,
    thinkingCursors,
    contextInput: isPiHarness(active) ? (((activeDraft as SubagentPolicy).contextWindow ?? null) === null ? '' : String((activeDraft as SubagentPolicy).contextWindow)) : '',
    modelInput: activeDraft.models.join(', '),
    error: null,
  };
}

function moveCursor(cursor: number, total: number, delta: number): number {
  if (total <= 0) return 0;
  return ((cursor + delta) % total + total) % total;
}

function mainItemCount(state: PolicyWizardState): number {
  return policyWizardMainItems(state).length;
}

function openModelScreen(state: PolicyWizardState): PolicyWizardState {
  const harness = activeHarnessDef(state);
  if (!harness.supportsModel) {
    return { ...state, error: `harness "${harness.id}" 不支持模型配置（由 harness 插件控制）` };
  }
  const options = wizardModelOptions(state);
  const draft = activeDraft(state);
  if (options.length === 0) {
    return { ...state, screen: 'model-input', modelInput: draft.models.join(', '), error: null };
  }
  const current = options.findIndex((model) => draft.models.includes(model));
  const stored = state.modelCursors[harness.id] ?? 0;
  return {
    ...state,
    screen: 'model',
    modelCursors: {
      ...state.modelCursors,
      [harness.id]: clamp(current >= 0 ? current : stored, 0, options.length),
    },
    error: null,
  };
}

function toggleModelAt(state: PolicyWizardState, index: number): PolicyWizardState {
  const harness = activeHarnessDef(state);
  if (!harness.supportsModel) return state;
  const options = wizardModelOptions(state);
  const draft = activeDraft(state);
  if (index >= options.length) {
    return { ...state, screen: 'model-input', modelInput: draft.models.join(', '), error: null };
  }
  const model = options[index];
  if (!model) return state;
  const selected = draft.models.includes(model);
  const models = selected
    ? draft.models.filter((entry) => entry !== model)
    : [...draft.models, model];
  const nextDraft = isPiHarness(harness)
    ? { ...(draft as SubagentPolicy), models }
    : { ...(draft as ExternalSubagentPolicy), models };
  const nextState: PolicyWizardState = {
    ...state,
    drafts: { ...state.drafts, [harness.id]: nextDraft },
    error: null,
  };
  const nextOptions = wizardModelOptions(nextState);
  nextState.modelCursors = {
    ...state.modelCursors,
    [harness.id]: clamp(index, 0, nextOptions.length),
  };
  return nextState;
}

function confirmMain(state: PolicyWizardState): PolicyWizardStep {
  const item = policyWizardMainItems(state)[state.mainCursor];
  if (!item) return { state };
  const harness = activeHarnessDef(state);
  switch (item.id) {
    case 'harness': {
      const index = state.harnesses.findIndex((entry) => entry.id === state.activeHarness);
      return { state: { ...state, screen: 'harness', harnessCursor: index >= 0 ? index : 0, error: null } };
    }
    case 'model':
      return { state: openModelScreen(state) };
    case 'thinking': {
      const pi = piDraftOf(state, harness.id);
      return {
        state: {
          ...state,
          screen: 'thinking',
          thinkingCursors: {
            ...state.thinkingCursors,
            [harness.id]: Math.max(0, THINKING_LEVELS.indexOf(highestThinkingLevel(pi.thinkingLevels) ?? 'high')),
          },
          error: null,
        },
      };
    }
    case 'context': {
      const pi = piDraftOf(state, harness.id);
      return {
        state: {
          ...state,
          screen: 'context',
          contextInput: pi.contextWindow === null ? '' : String(pi.contextWindow),
          error: null,
        },
      };
    }
    case 'save': {
      const draft = activeDraft(state);
      if (draft.models.length === 0) {
        return { state: { ...state, error: '至少选择一个允许的模型' } };
      }
      if (isPiHarness(harness)) {
        const pi = draft as SubagentPolicy;
        const ceiling = highestThinkingLevel(pi.thinkingLevels);
        if (!ceiling) {
          return { state: { ...state, error: '至少选择一项 thinking 强度' } };
        }
        return {
          state,
          outcome: {
            kind: 'save',
            harnessId: harness.id,
            policy: {
              models: [...pi.models],
              thinkingLevels: thinkingLevelsUpTo(ceiling),
              contextWindow: pi.contextWindow,
            },
          },
        };
      }
      return {
        state,
        outcome: {
          kind: 'save',
          harnessId: harness.id,
          policy: { models: [...(draft as ExternalSubagentPolicy).models] },
        },
      };
    }
    case 'delete':
      return { state, outcome: { kind: 'delete', harnessId: harness.id } };
    default:
      return { state, outcome: { kind: 'cancel' } };
  }
}

function confirmScreen(state: PolicyWizardState): PolicyWizardStep {
  const harness = activeHarnessDef(state);
  const draft = activeDraft(state);
  if (state.screen === 'harness') {
    const chosen = state.harnesses[state.harnessCursor];
    if (!chosen) return { state };
    const chosenDraft = state.drafts[chosen.id] ?? defaultDraftFor(chosen);
    const nextState: PolicyWizardState = {
      ...state,
      screen: 'main',
      activeHarness: chosen.id,
      harnessCursor: state.harnessCursor,
      contextInput: isPiHarness(chosen)
        ? ((chosenDraft as SubagentPolicy).contextWindow === null ? '' : String((chosenDraft as SubagentPolicy).contextWindow))
        : '',
      modelInput: chosenDraft.models.join(', '),
      error: null,
    };
    nextState.mainCursor = clamp(state.mainCursor, 0, Math.max(0, mainItemCount(nextState) - 1));
    return { state: nextState };
  }
  if (state.screen === 'model') {
    return { state: toggleModelAt(state, state.modelCursors[harness.id] ?? 0) };
  }
  if (state.screen === 'model-input') {
    const models = parseModelIdList(state.modelInput);
    if (models.length === 0) return { state: { ...state, error: '至少输入一个模型（provider/model）' } };
    return {
      state: {
        ...state,
        screen: 'main',
        drafts: { ...state.drafts, [harness.id]: { ...draft, models } },
        error: null,
      },
    };
  }
  if (state.screen === 'thinking') {
    if (!isPiHarness(harness)) return { state: { ...state, screen: 'main', error: null } };
    const level = THINKING_LEVELS[state.thinkingCursors[harness.id] ?? 0] ?? 'high';
    const pi = draft as SubagentPolicy;
    return {
      state: {
        ...state,
        screen: 'main',
        drafts: {
          ...state.drafts,
          [harness.id]: { ...pi, thinkingLevels: thinkingLevelsUpTo(level) },
        },
        error: null,
      },
    };
  }
  if (state.screen === 'context') {
    if (!isPiHarness(harness)) return { state: { ...state, screen: 'main', error: null } };
    const parsed = parseContextWindowInput(state.contextInput);
    if (!parsed.ok) {
      return { state: { ...state, error: 'contextWindow 必须是正整数，或留空/none 表示不限制' } };
    }
    const pi = draft as SubagentPolicy;
    return {
      state: {
        ...state,
        screen: 'main',
        drafts: { ...state.drafts, [harness.id]: { ...pi, contextWindow: parsed.value } },
        error: null,
      },
    };
  }
  return confirmMain(state);
}

function cancelScreen(state: PolicyWizardState): PolicyWizardStep {
  if (state.screen === 'main') return { state, outcome: { kind: 'cancel' } };
  if (state.screen === 'harness') return { state: { ...state, screen: 'main', error: null } };
  if (state.screen === 'model-input') {
    const target = wizardModelOptions(state).length > 0 ? 'model' : 'main';
    return { state: { ...state, screen: target, error: null } };
  }
  return { state: { ...state, screen: 'main', error: null } };
}

function navigateScreen(state: PolicyWizardState, event: PolicyWizardEvent): PolicyWizardState {
  const delta = event.type === 'up' ? -1
    : event.type === 'down' ? 1
      : event.type === 'pageUp' ? -MODEL_PAGE_SIZE
        : event.type === 'pageDown' ? MODEL_PAGE_SIZE
          : 0;
  if (delta === 0) return state;
  if (state.screen === 'main') {
    return { ...state, mainCursor: moveCursor(state.mainCursor, mainItemCount(state), delta) };
  }
  if (state.screen === 'harness') {
    return { ...state, harnessCursor: moveCursor(state.harnessCursor, state.harnesses.length, delta) };
  }
  if (state.screen === 'model') {
    const harness = activeHarnessDef(state);
    const total = wizardModelOptions(state).length + 1;
    const current = state.modelCursors[harness.id] ?? 0;
    return { ...state, modelCursors: { ...state.modelCursors, [harness.id]: moveCursor(current, total, delta) } };
  }
  if (state.screen === 'thinking') {
    const harness = activeHarnessDef(state);
    const current = state.thinkingCursors[harness.id] ?? 0;
    return { ...state, thinkingCursors: { ...state.thinkingCursors, [harness.id]: moveCursor(current, THINKING_LEVELS.length, delta) } };
  }
  return state;
}

function appendPrintable(current: string, data: string, limit: number): string {
  let out = current;
  for (const char of data) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 32 || code === 127) continue;
    if (out.length >= limit) break;
    out += char;
  }
  return out;
}

function backspaceString(current: string): string {
  const chars = Array.from(current);
  chars.pop();
  return chars.join('');
}

function handleText(state: PolicyWizardState, data: string): PolicyWizardState {
  const harness = activeHarnessDef(state);
  if (state.screen === 'context' && isPiHarness(harness)) {
    return { ...state, contextInput: appendPrintable(state.contextInput, data, 32), error: null };
  }
  if (state.screen === 'model-input') {
    return { ...state, modelInput: appendPrintable(state.modelInput, data, 512), error: null };
  }
  if (state.screen === 'model' && data === ' ') {
    return toggleModelAt(state, state.modelCursors[harness.id] ?? 0);
  }
  return state;
}

export function reducePolicyWizard(state: PolicyWizardState, event: PolicyWizardEvent): PolicyWizardStep {
  switch (event.type) {
    case 'up':
    case 'down':
    case 'pageUp':
    case 'pageDown':
      return { state: navigateScreen(state, event) };
    case 'confirm':
      return confirmScreen(state);
    case 'cancel':
      return cancelScreen(state);
    case 'backspace': {
      if (state.screen === 'context') {
        return { state: { ...state, contextInput: backspaceString(state.contextInput), error: null } };
      }
      if (state.screen === 'model-input') {
        return { state: { ...state, modelInput: backspaceString(state.modelInput), error: null } };
      }
      return { state };
    }
    case 'text':
      return { state: handleText(state, event.data) };
  }
}

function windowRange(cursor: number, total: number, maxRows = WIZARD_VISIBLE_ROWS): { start: number; end: number } {
  if (total <= maxRows) return { start: 0, end: total };
  const start = Math.max(0, Math.min(cursor - Math.floor(maxRows / 2), total - maxRows));
  return { start, end: start + maxRows };
}

function renderMain(state: PolicyWizardState): string[] {
  const harness = activeHarnessDef(state);
  const lines = ['pi-hc.subagent 设置（/pi-hc-settings）'];
  const items = policyWizardMainItems(state);
  items.forEach((item, index) => {
    lines.push(`${state.mainCursor === index ? '> ' : '  '}${item.label}`);
  });
  if (!harness.supportsModel) {
    lines.push('  model: 不支持（由 harness 插件决定）');
  }
  return lines;
}

function renderHarness(state: PolicyWizardState): string[] {
  const lines = ['harness — 选择要配置的 agent harness（Enter 切换，Esc 返回）'];
  state.harnesses.forEach((harness, index) => {
    const focused = state.harnessCursor === index;
    const tags = [
      harness.id === state.activeHarness ? '(当前)' : '',
      harness.kind === 'pi' ? '一等公民' : '二等公民',
      harness.supportsModel ? '' : '无模型配置',
    ].filter(Boolean).join(' · ');
    lines.push(`${focused ? '> ' : '  '}${harness.name} (${harness.id})${tags ? ` — ${tags}` : ''}`);
  });
  return lines;
}

function renderModel(state: PolicyWizardState): string[] {
  const harness = activeHarnessDef(state);
  const draft = activeDraft(state);
  const options = wizardModelOptions(state);
  const total = options.length + 1;
  const cursor = state.modelCursors[harness.id] ?? 0;
  const lines = [`model — 选择 ${harness.name} 允许的模型（Enter/空格 勾选，Esc 返回）`];
  const range = windowRange(cursor, total);
  if (range.start > 0) lines.push(`  … (${cursor + 1}/${total})`);
  const chosen = new Set(draft.models);
  for (let index = range.start; index < range.end; index += 1) {
    const focused = cursor === index;
    if (index === options.length) {
      lines.push(`${focused ? '> ' : '  '}+ 手动输入...`);
    } else {
      const model = options[index]!;
      lines.push(`${focused ? '> ' : '  '}${chosen.has(model) ? '[x]' : '[ ]'} ${model}`);
    }
  }
  if (range.end < total) lines.push(`  … (${cursor + 1}/${total})`);
  return lines;
}

function renderThinking(state: PolicyWizardState): string[] {
  const harness = activeHarnessDef(state);
  const pi = piDraftOf(state, harness.id);
  const current = highestThinkingLevel(pi.thinkingLevels);
  const cursor = state.thinkingCursors[harness.id] ?? 0;
  const lines = ['thinking — 选择强度上限（该等级及以下都允许，Esc 返回）'];
  for (let index = 0; index < THINKING_LEVELS.length; index += 1) {
    const level = THINKING_LEVELS[index]!;
    const selected = cursor === index;
    lines.push(`${selected ? '> ' : '  '}${level}${level === current ? ' (当前)' : ''}`);
  }
  return lines;
}

export function renderPolicyWizard(state: PolicyWizardState): string[] {
  let lines: string[];
  if (state.screen === 'main') {
    lines = renderMain(state);
  } else if (state.screen === 'harness') {
    lines = renderHarness(state);
  } else if (state.screen === 'model') {
    lines = renderModel(state);
  } else if (state.screen === 'model-input') {
    lines = [
      'model — 输入允许的模型（provider/model，多个用逗号分隔）',
      `> ${state.modelInput}`,
    ];
  } else if (state.screen === 'thinking') {
    lines = renderThinking(state);
  } else {
    lines = [
      'contextWindow — 输入上下文窗口 tokens（留空或 none 表示不限制）',
      `> ${state.contextInput}`,
    ];
  }
  if (state.error) lines.push(`error: ${state.error}`);
  const hint = state.screen === 'main'
    ? '提示: ↑↓ 移动 · Enter 选择/编辑 · Esc 取消'
    : state.screen === 'harness'
      ? '提示: ↑↓ 移动 · Enter 切换 harness · Esc 返回'
      : state.screen === 'model'
        ? '提示: ↑↓ 移动 · Enter/空格 勾选 · Esc 返回'
        : state.screen === 'thinking'
          ? '提示: ↑↓ 移动 · Enter 设为强度上限 · Esc 返回'
          : '提示: 输入文本 · Enter 确认 · Esc 返回';
  lines.push(hint);
  return lines;
}
