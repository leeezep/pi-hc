/**
 * Pure state machine for the `/pi-hc-settings` interactive subagent policy editor.
 *
 * State (screen, draft policy, per-screen cursors, input buffers) is updated by
 * `reducePolicyWizard`; the TUI adapter in `subagent-policy-command.ts` only renders lines and
 * translates key bindings. Cursors live per screen so toggling a model or returning from a
 * sub-screen never resets the pointer to the top of the list.
 */
import {
  formatThinkingAllowlist,
  highestThinkingLevel,
  parseContextWindowInput,
  parseModelIdList,
  thinkingLevelsUpTo,
  type SubagentPolicy,
} from './subagent-policy.ts';
import { THINKING_LEVELS } from './thinking.ts';

export type PolicyWizardScreen = 'main' | 'model' | 'model-input' | 'thinking' | 'context';

export interface PolicyWizardState {
  screen: PolicyWizardScreen;
  draft: SubagentPolicy;
  availableModels: string[];
  /** Main menu cursor (retained when sub-screens return). */
  mainCursor: number;
  /** Model list cursor; index `modelOptions.length` is the manual-entry row. */
  modelCursor: number;
  /** Thinking ceiling cursor in THINKING_LEVELS. */
  thinkingCursor: number;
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
  | { kind: 'save'; policy: SubagentPolicy }
  | { kind: 'delete' }
  | { kind: 'cancel' };

export interface PolicyWizardStep {
  state: PolicyWizardState;
  outcome?: PolicyWizardOutcome;
}

const MAIN_ITEM = {
  MODEL: 0,
  THINKING: 1,
  CONTEXT: 2,
  SAVE: 3,
  DELETE: 4,
  CANCEL: 5,
} as const;
export const MAIN_ITEM_COUNT = 6;
const MODEL_PAGE_SIZE = 8;
const WIZARD_VISIBLE_ROWS = 10;

export function wizardModelOptions(state: Pick<PolicyWizardState, 'availableModels' | 'draft'>): string[] {
  return [...new Set([...state.availableModels, ...state.draft.models])].sort();
}

function cloneDraft(policy: SubagentPolicy): SubagentPolicy {
  return {
    models: [...policy.models],
    thinkingLevels: [...policy.thinkingLevels],
    contextWindow: policy.contextWindow,
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max));
}

export function createPolicyWizardState(
  draft: SubagentPolicy,
  availableModels: readonly string[] = [],
): PolicyWizardState {
  const copy = cloneDraft(draft);
  const ceiling = highestThinkingLevel(copy.thinkingLevels) ?? 'high';
  // Keep currently configured models in the selectable list even when they are not in the
  // scoped/available model set, so toggling one off leaves its row in place (re-checkable and
  // never dropping the cursor to the top).
  const available = [...new Set([...availableModels, ...copy.models])].sort();
  const options = [...new Set([...available, ...copy.models])].sort();
  const currentModel = options.findIndex((model) => copy.models.includes(model));
  return {
    screen: 'main',
    draft: copy,
    availableModels: available,
    mainCursor: 0,
    modelCursor: currentModel >= 0 ? currentModel : 0,
    thinkingCursor: Math.max(0, THINKING_LEVELS.indexOf(ceiling)),
    contextInput: copy.contextWindow === null ? '' : String(copy.contextWindow),
    modelInput: copy.models.join(', '),
    error: null,
  };
}

function moveCursor(cursor: number, total: number, delta: number): number {
  if (total <= 0) return 0;
  return ((cursor + delta) % total + total) % total;
}

function openModelScreen(state: PolicyWizardState): PolicyWizardState {
  const options = wizardModelOptions(state);
  if (options.length === 0) {
    return { ...state, screen: 'model-input', modelInput: state.draft.models.join(', '), error: null };
  }
  const current = options.findIndex((model) => state.draft.models.includes(model));
  return {
    ...state,
    screen: 'model',
    modelCursor: clamp(current >= 0 ? current : state.modelCursor, 0, options.length),
    error: null,
  };
}

function toggleModelAt(state: PolicyWizardState, index: number): PolicyWizardState {
  const options = wizardModelOptions(state);
  if (index >= options.length) {
    return { ...state, screen: 'model-input', modelInput: state.draft.models.join(', '), error: null };
  }
  const model = options[index];
  if (!model) return state;
  const selected = state.draft.models.includes(model);
  const models = selected
    ? state.draft.models.filter((entry) => entry !== model)
    : [...state.draft.models, model];
  const draft = { ...state.draft, models };
  const nextOptions = wizardModelOptions({ availableModels: state.availableModels, draft });
  return {
    ...state,
    draft,
    modelCursor: clamp(index, 0, nextOptions.length),
    error: null,
  };
}

function confirmMain(state: PolicyWizardState): PolicyWizardStep {
  switch (state.mainCursor) {
    case MAIN_ITEM.MODEL:
      return { state: openModelScreen(state) };
    case MAIN_ITEM.THINKING:
      return {
        state: {
          ...state,
          screen: 'thinking',
          thinkingCursor: Math.max(0, THINKING_LEVELS.indexOf(highestThinkingLevel(state.draft.thinkingLevels) ?? 'high')),
          error: null,
        },
      };
    case MAIN_ITEM.CONTEXT:
      return {
        state: {
          ...state,
          screen: 'context',
          contextInput: state.draft.contextWindow === null ? '' : String(state.draft.contextWindow),
          error: null,
        },
      };
    case MAIN_ITEM.SAVE: {
      if (state.draft.models.length === 0) {
        return { state: { ...state, error: '至少选择一个允许的模型' } };
      }
      const ceiling = highestThinkingLevel(state.draft.thinkingLevels);
      if (!ceiling) {
        return { state: { ...state, error: '至少选择一项 thinking 强度' } };
      }
      return {
        state,
        outcome: {
          kind: 'save',
          policy: {
            models: [...state.draft.models],
            thinkingLevels: thinkingLevelsUpTo(ceiling),
            contextWindow: state.draft.contextWindow,
          },
        },
      };
    }
    case MAIN_ITEM.DELETE:
      return { state, outcome: { kind: 'delete' } };
    default:
      return { state, outcome: { kind: 'cancel' } };
  }
}

function confirmScreen(state: PolicyWizardState): PolicyWizardStep {
  if (state.screen === 'model') return { state: toggleModelAt(state, state.modelCursor) };
  if (state.screen === 'model-input') {
    const models = parseModelIdList(state.modelInput);
    if (models.length === 0) return { state: { ...state, error: '至少输入一个模型（provider/model）' } };
    return {
      state: {
        ...state,
        screen: 'main',
        draft: { ...state.draft, models },
        error: null,
      },
    };
  }
  if (state.screen === 'thinking') {
    const level = THINKING_LEVELS[state.thinkingCursor] ?? 'high';
    return {
      state: {
        ...state,
        screen: 'main',
        draft: { ...state.draft, thinkingLevels: thinkingLevelsUpTo(level) },
        error: null,
      },
    };
  }
  if (state.screen === 'context') {
    const parsed = parseContextWindowInput(state.contextInput);
    if (!parsed.ok) {
      return { state: { ...state, error: 'contextWindow 必须是正整数，或留空/none 表示不限制' } };
    }
    return {
      state: {
        ...state,
        screen: 'main',
        draft: { ...state.draft, contextWindow: parsed.value },
        error: null,
      },
    };
  }
  return confirmMain(state);
}

function cancelScreen(state: PolicyWizardState): PolicyWizardStep {
  if (state.screen === 'main') return { state, outcome: { kind: 'cancel' } };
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
    return { ...state, mainCursor: moveCursor(state.mainCursor, MAIN_ITEM_COUNT, delta) };
  }
  if (state.screen === 'model') {
    const total = wizardModelOptions(state).length + 1;
    return { ...state, modelCursor: moveCursor(state.modelCursor, total, delta) };
  }
  if (state.screen === 'thinking') {
    return { ...state, thinkingCursor: moveCursor(state.thinkingCursor, THINKING_LEVELS.length, delta) };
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
  if (state.screen === 'context') {
    return { ...state, contextInput: appendPrintable(state.contextInput, data, 32), error: null };
  }
  if (state.screen === 'model-input') {
    return { ...state, modelInput: appendPrintable(state.modelInput, data, 512), error: null };
  }
  if (state.screen === 'model' && data === ' ') {
    return toggleModelAt(state, state.modelCursor);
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
  const models = state.draft.models.length > 0 ? state.draft.models.join(', ') : '(未设置)';
  const thinking = formatThinkingAllowlist(state.draft.thinkingLevels);
  const context = state.draft.contextWindow === null ? '不限制' : String(state.draft.contextWindow);
  const items = [
    `model: ${models}`,
    `thinking: ${thinking}`,
    `contextWindow: ${context}`,
    '保存并应用',
    '删除策略',
    '取消',
  ];
  return [
    'pi-hc.subagent 设置（/pi-hc-settings）',
    ...items.map((item, index) => `${state.mainCursor === index ? '> ' : '  '}${item}`),
  ];
}

function renderModel(state: PolicyWizardState): string[] {
  const options = wizardModelOptions(state);
  const total = options.length + 1;
  const lines = ['model — 选择允许的模型（Enter/空格 勾选，Esc 返回）'];
  const range = windowRange(state.modelCursor, total);
  if (range.start > 0) lines.push(`  … (${state.modelCursor + 1}/${total})`);
  const chosen = new Set(state.draft.models);
  for (let index = range.start; index < range.end; index += 1) {
    const focused = state.modelCursor === index;
    if (index === options.length) {
      lines.push(`${focused ? '> ' : '  '}+ 手动输入...`);
    } else {
      const model = options[index]!;
      lines.push(`${focused ? '> ' : '  '}${chosen.has(model) ? '[x]' : '[ ]'} ${model}`);
    }
  }
  if (range.end < total) lines.push(`  … (${state.modelCursor + 1}/${total})`);
  return lines;
}

function renderThinking(state: PolicyWizardState): string[] {
  const current = highestThinkingLevel(state.draft.thinkingLevels);
  const lines = ['thinking — 选择强度上限（该等级及以下都允许，Esc 返回）'];
  for (let index = 0; index < THINKING_LEVELS.length; index += 1) {
    const level = THINKING_LEVELS[index]!;
    const selected = state.thinkingCursor === index;
    lines.push(`${selected ? '> ' : '  '}${level}${level === current ? ' (当前)' : ''}`);
  }
  return lines;
}

export function renderPolicyWizard(state: PolicyWizardState): string[] {
  let lines: string[];
  if (state.screen === 'main') {
    lines = renderMain(state);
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
    : state.screen === 'model'
      ? '提示: ↑↓ 移动 · Enter/空格 勾选 · Esc 返回'
      : state.screen === 'thinking'
        ? '提示: ↑↓ 移动 · Enter 设为强度上限 · Esc 返回'
        : '提示: 输入文本 · Enter 确认 · Esc 返回';
  lines.push(hint);
  return lines;
}
