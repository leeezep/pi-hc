/** Pure interactive state machine for `/pi-hc-settings`: harness switching, cursor retention, ceilings and rendering. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createPolicyWizardState,
  policyWizardMainItems,
  reducePolicyWizard,
  renderPolicyWizard,
  wizardModelOptions,
  type PolicyWizardDraft,
  type PolicyWizardEvent,
  type PolicyWizardHarness,
  type PolicyWizardState,
} from '../src/subagent-policy-ui.ts';
import type { SubagentPolicy } from '../src/subagent-policy.ts';
import { THINKING_LEVELS } from '../src/thinking.ts';

const piHarness: PolicyWizardHarness = { id: 'pi', name: 'Pi', kind: 'pi', supportsModel: true, availableModels: [] };
const codefreeHarness: PolicyWizardHarness = {
  id: 'codefree-o', name: 'CodeFree-O', kind: 'external', supportsModel: true, availableModels: [],
};
const genericHarness: PolicyWizardHarness = {
  id: 'claude', name: 'Claude Code', kind: 'external', supportsModel: false, availableModels: [],
};

const baseDraft: SubagentPolicy = {
  models: ['magpie/cheap'],
  thinkingLevels: ['low', 'medium', 'high'],
  contextWindow: 100_000,
};

function piState(over: Partial<SubagentPolicy> = {}, availableModels: readonly string[] = []): PolicyWizardState {
  return createPolicyWizardState({
    harnesses: [{ ...piHarness, availableModels }],
    drafts: { pi: { ...baseDraft, ...over } },
  });
}

function piDraft(state: PolicyWizardState): SubagentPolicy {
  return state.drafts.pi as SubagentPolicy;
}

function run(state: PolicyWizardState, ...events: PolicyWizardEvent[]) {
  let current = state;
  let outcome;
  for (const event of events) {
    const step = reducePolicyWizard(current, event);
    current = step.state;
    outcome = step.outcome;
  }
  return { state: current, outcome };
}

test('policy wizard: renders harness and Pi field labels model/thinking/contextWindow', () => {
  const state = piState({}, ['magpie/cheap', 'magpie/other']);
  const lines = renderPolicyWizard(state);
  assert.match(lines[0]!, /pi-hc-settings/);
  assert.equal(lines.some((line) => line.startsWith('> harness: Pi (pi)')), true);
  assert.equal(lines.some((line) => line.startsWith('  model: magpie/cheap')), true);
  assert.match(lines.join('\n'), /thinking: 自定义（low, medium, high）/);
  assert.match(lines.join('\n'), /contextWindow: 100000/);
  const ceilingState = piState({ thinkingLevels: ['off', 'minimal', 'low', 'medium', 'high'] });
  assert.match(renderPolicyWizard(ceilingState).join('\n'), /thinking: <= high（off, minimal, low, medium, high）/);
});

test('policy wizard: toggling models keeps the cursor on the same row (no reset to top)', () => {
  let state = piState({}, ['magpie/cheap', 'magpie/other', 'magpie/third']);
  assert.deepEqual(wizardModelOptions(state), ['magpie/cheap', 'magpie/other', 'magpie/third']);
  // Move from harness (0) to model (1), open model screen; cursor starts on the selected model.
  let step = reducePolicyWizard(state, { type: 'down' });
  state = step.state;
  step = reducePolicyWizard(state, { type: 'confirm' });
  state = step.state;
  assert.equal(state.screen, 'model');
  assert.equal(state.modelCursors.pi, 0);
  state = run(state, { type: 'down' }, { type: 'confirm' }).state;
  assert.equal(state.screen, 'model');
  assert.equal(state.modelCursors.pi, 1, 'cursor stays on the toggled row');
  assert.deepEqual(piDraft(state).models, ['magpie/cheap', 'magpie/other']);
  state = run(state, { type: 'text', data: ' ' }).state;
  assert.equal(state.modelCursors.pi, 1);
  assert.deepEqual(piDraft(state).models, ['magpie/cheap']);
  state = run(state, { type: 'down' }, { type: 'confirm' }).state;
  assert.equal(state.modelCursors.pi, 2);
  assert.deepEqual(piDraft(state).models, ['magpie/cheap', 'magpie/third']);
  const lines = renderPolicyWizard(state);
  assert.equal(lines.some((line) => line.startsWith('> [x] magpie/third')), true);
  assert.equal(lines.some((line) => line.startsWith('  [ ] magpie/other')), true);
  step = reducePolicyWizard(state, { type: 'cancel' });
  state = step.state;
  assert.equal(state.screen, 'main');
  assert.equal(state.mainCursor, 1, 'main cursor stays on model row');
  assert.equal(step.outcome, undefined);
});

test('policy wizard: configured models stay listed when not in the scoped set', () => {
  let state = piState({ models: ['custom/old'], thinkingLevels: ['high'], contextWindow: null }, ['scoped/new']);
  assert.deepEqual(wizardModelOptions(state), ['custom/old', 'scoped/new']);
  state = run(state, { type: 'down' }, { type: 'confirm' }).state;
  assert.equal(state.modelCursors.pi, 0);
  state = run(state, { type: 'confirm' }).state;
  assert.equal(state.screen, 'model');
  assert.equal(state.modelCursors.pi, 0);
  assert.deepEqual(piDraft(state).models, []);
  assert.deepEqual(wizardModelOptions(state), ['custom/old', 'scoped/new']);
  assert.equal(renderPolicyWizard(state).some((line) => line.startsWith('> [ ] custom/old')), true);
  state = run(state, { type: 'confirm' }).state;
  assert.deepEqual(piDraft(state).models, ['custom/old']);
});

test('policy wizard: main cursor is retained across Pi sub-screens', () => {
  let state = piState({}, ['magpie/cheap', 'magpie/other']);
  // main items: 0 harness, 1 model, 2 thinking, 3 context, 4 save, 5 delete, 6 cancel
  state = run(state, { type: 'down' }, { type: 'down' }, { type: 'confirm' }).state;
  assert.equal(state.screen, 'thinking');
  state = run(state, { type: 'confirm' }).state;
  assert.equal(state.screen, 'main');
  assert.equal(state.mainCursor, 2, 'main cursor stays on thinking instead of jumping to top');
  state = run(state, { type: 'down' }, { type: 'confirm' }).state;
  assert.equal(state.screen, 'context');
  state = run(state, { type: 'cancel' }).state;
  assert.equal(state.screen, 'main');
  assert.equal(state.mainCursor, 3);
  assert.equal(renderPolicyWizard(state).some((line) => line.startsWith('> contextWindow:')), true);
});

test('policy wizard: thinking selection is a strength ceiling allowing every level below it', () => {
  let state = piState({ thinkingLevels: ['high'] });
  state = run(state, { type: 'down' }, { type: 'down' }, { type: 'confirm' }).state;
  assert.equal(state.screen, 'thinking');
  assert.equal(state.thinkingCursors.pi, THINKING_LEVELS.indexOf('high'));
  assert.equal(renderPolicyWizard(state).some((line) => line.startsWith('> high (当前)')), true);

  state = run(state, { type: 'down' }, { type: 'down' }, { type: 'confirm' }).state;
  assert.deepEqual(piDraft(state).thinkingLevels, THINKING_LEVELS);
  assert.equal(state.screen, 'main');
  assert.equal(state.mainCursor, 2);

  state = run(state, { type: 'confirm' }, { type: 'up' }, { type: 'up' }, { type: 'up' }, { type: 'up' }, { type: 'confirm' }).state;
  assert.deepEqual(piDraft(state).thinkingLevels, ['off', 'minimal', 'low']);
  const saved = run(state, { type: 'down' }, { type: 'down' }, { type: 'confirm' });
  assert.equal(saved.outcome?.kind, 'save');
  if (saved.outcome?.kind === 'save') {
    assert.equal(saved.outcome.harnessId, 'pi');
    const policy = saved.outcome.policy as SubagentPolicy;
    assert.deepEqual(policy.thinkingLevels, ['off', 'minimal', 'low']);
    assert.deepEqual(policy.models, ['magpie/cheap']);
  }
});

test('policy wizard: context input validates, supports none, and return keeps main cursor', () => {
  let state = piState();
  state = run(state, { type: 'down' }, { type: 'down' }, { type: 'down' }, { type: 'confirm' }).state;
  assert.equal(state.screen, 'context');
  assert.equal(state.contextInput, '100000');
  for (let index = 0; index < 6; index += 1) state = run(state, { type: 'backspace' }).state;
  assert.equal(state.contextInput, '');
  state = run(state, { type: 'text', data: '0' }, { type: 'confirm' }).state;
  assert.equal(state.screen, 'context');
  assert.match(state.error ?? '', /contextWindow/);
  state = run(state, { type: 'backspace' }, { type: 'text', data: 'none' }, { type: 'confirm' }).state;
  assert.equal(state.screen, 'main');
  assert.equal(state.mainCursor, 3);
  assert.equal(piDraft(state).contextWindow, null);
  assert.match(renderPolicyWizard(state).join('\n'), /contextWindow: 不限制/);
});

test('policy wizard: manual model input row and save validation', () => {
  let state = piState({ models: [] });
  state = run(state, { type: 'down' }, { type: 'confirm' }).state;
  assert.equal(state.screen, 'model-input');
  state = run(state, { type: 'text', data: 'magpie/one, magpie/two' }, { type: 'confirm' }).state;
  assert.equal(state.screen, 'main');
  assert.deepEqual(piDraft(state).models, ['magpie/one', 'magpie/two']);

  state = piState({ models: [] }, ['magpie/candidate']);
  state = run(state, { type: 'down' }, { type: 'confirm' }).state;
  assert.equal(state.screen, 'model');
  state = run(state, { type: 'down' }, { type: 'confirm' }).state;
  assert.equal(state.screen, 'model-input');
  assert.match(renderPolicyWizard(state).join('\n'), /model — 输入允许的模型/);

  // Save item is index 4 on Pi; empty models blocks saving with an error without leaving main.
  state = piState({ models: [], thinkingLevels: ['high'], contextWindow: null });
  const blocked = run(state, { type: 'down' }, { type: 'down' }, { type: 'down' }, { type: 'down' }, { type: 'confirm' });
  assert.equal(blocked.outcome, undefined);
  assert.match(blocked.state.error ?? '', /至少选择一个允许的模型/);
  const emptyThinking = run(
    piState({ models: ['a/b'], thinkingLevels: [], contextWindow: null }),
    { type: 'down' }, { type: 'down' }, { type: 'down' }, { type: 'down' }, { type: 'confirm' },
  );
  assert.match(emptyThinking.state.error ?? '', /thinking/);
});

test('policy wizard: cancelling manual input returns to main when there are no candidates', () => {
  let state = piState({ models: [] });
  state = run(state, { type: 'down' }, { type: 'confirm' }).state;
  assert.equal(state.screen, 'model-input');
  state = run(state, { type: 'cancel' }).state;
  assert.equal(state.screen, 'main');
  assert.equal(state.mainCursor, 1);
});

test('policy wizard: switches harnesses, edits per-harness drafts independently and exposes external model-only menu', () => {
  const drafts: Record<string, PolicyWizardDraft> = {
    pi: { ...baseDraft },
    'codefree-o': { models: ['codefree/a'] },
    claude: { models: [] },
  };
  let state = createPolicyWizardState({
    harnesses: [
      { ...piHarness, availableModels: ['magpie/cheap', 'magpie/other'] },
      { ...codefreeHarness, availableModels: ['codefree/a', 'codefree/b'] },
      genericHarness,
    ],
    activeHarness: 'pi',
    drafts,
  });
  assert.deepEqual(policyWizardMainItems(state).map((item) => item.id), ['harness', 'model', 'thinking', 'context', 'save', 'delete', 'cancel']);

  // Open harness picker and switch to codefree-o.
  state = run(state, { type: 'confirm' }).state;
  assert.equal(state.screen, 'harness');
  const harnessLines = renderPolicyWizard(state);
  assert.equal(harnessLines.some((line) => line.includes('Pi (pi)') && line.includes('一等公民')), true);
  assert.equal(harnessLines.some((line) => line.includes('CodeFree-O (codefree-o)') && line.includes('二等公民')), true);
  assert.equal(harnessLines.some((line) => line.includes('Claude Code (claude)') && line.includes('无模型配置')), true);
  state = run(state, { type: 'down' }, { type: 'confirm' }).state;
  assert.equal(state.screen, 'main');
  assert.equal(state.activeHarness, 'codefree-o');
  assert.deepEqual(policyWizardMainItems(state).map((item) => item.id), ['harness', 'model', 'save', 'delete', 'cancel']);
  const externalLines = renderPolicyWizard(state).join('\n');
  assert.match(externalLines, /> harness: CodeFree-O \(codefree-o\)/);
  assert.match(externalLines, /model: codefree\/a/);
  assert.doesNotMatch(externalLines, /thinking:/);
  assert.doesNotMatch(externalLines, /contextWindow:/);

  // Toggle codefree/ b on (cursor starts on codefree/a), save as external policy.
  state = run(state, { type: 'down' }, { type: 'confirm' }).state;
  assert.equal(state.screen, 'model');
  assert.deepEqual(wizardModelOptions(state), ['codefree/a', 'codefree/b']);
  state = run(state, { type: 'down' }, { type: 'confirm' }).state;
  assert.deepEqual(state.drafts['codefree-o'], { models: ['codefree/a', 'codefree/b'] });
  assert.equal(state.modelCursors['codefree-o'], 1);
  const saved = run(state, { type: 'cancel' }, { type: 'down' }, { type: 'confirm' });
  assert.equal(saved.outcome?.kind, 'save');
  if (saved.outcome?.kind === 'save') {
    assert.equal(saved.outcome.harnessId, 'codefree-o');
    assert.deepEqual(saved.outcome.policy, { models: ['codefree/a', 'codefree/b'] });
  }

  // Switch back to Pi: its draft is untouched and its model cursor is preserved.
  const restored = run(saved.state, { type: 'up' }, { type: 'up' }, { type: 'confirm' }, { type: 'up' }, { type: 'confirm' }).state;
  assert.equal(restored.screen, 'main');
  assert.equal(restored.activeHarness, 'pi');
  assert.deepEqual(piDraft(restored).models, ['magpie/cheap']);
  assert.equal(restored.modelCursors.pi, 0);
});

test('policy wizard: generic external harness has no model editor or save item', () => {
  const state = createPolicyWizardState({
    harnesses: [genericHarness],
    activeHarness: 'claude',
    drafts: { claude: { models: [] } },
  });
  assert.deepEqual(policyWizardMainItems(state).map((item) => item.id), ['harness', 'delete', 'cancel']);
  const lines = renderPolicyWizard(state).join('\n');
  assert.match(lines, /model: 不支持（由 harness 插件决定）/);
  // Delete is index 1.
  const deleted = run(state, { type: 'down' }, { type: 'confirm' });
  assert.equal(deleted.outcome?.kind, 'delete');
  if (deleted.outcome?.kind === 'delete') assert.equal(deleted.outcome.harnessId, 'claude');
});

test('policy wizard: delete and cancel outcomes and long model list windowing', () => {
  const state = piState();
  const cancelled = run(state, { type: 'up' }, { type: 'confirm' });
  assert.equal(cancelled.outcome?.kind, 'cancel');
  const deleted = run(state, { type: 'down' }, { type: 'down' }, { type: 'down' }, { type: 'down' }, { type: 'down' }, { type: 'confirm' });
  assert.equal(deleted.outcome?.kind, 'delete');
  if (deleted.outcome?.kind === 'delete') assert.equal(deleted.outcome.harnessId, 'pi');

  const many = Array.from({ length: 20 }, (_, index) => `vendor/model-${String(index).padStart(2, '0')}`);
  let big = piState({ models: ['vendor/model-00'], thinkingLevels: ['high'], contextWindow: null }, many);
  big = run(big, { type: 'down' }, { type: 'confirm' }, { type: 'down' }, { type: 'down' }, { type: 'confirm' }).state;
  big = run(big, ...Array.from({ length: 12 }, () => ({ type: 'down' as const }))).state;
  const lines = renderPolicyWizard(big);
  assert.equal(lines.some((line) => line.includes('… (')), true);
  const cursor = big.modelCursors.pi ?? 0;
  const expectedModel = wizardModelOptions(big)[cursor];
  if (expectedModel) {
    assert.equal(lines.some((line) => line.startsWith('> ') && line.includes(expectedModel)), true, 'cursor row remains visible');
  }
});
