/** Pure interactive state machine for `/pi-hc-settings`: cursor retention, strength ceiling and rendering. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createPolicyWizardState,
  reducePolicyWizard,
  renderPolicyWizard,
  wizardModelOptions,
  type PolicyWizardEvent,
  type PolicyWizardState,
} from '../src/subagent-policy-ui.ts';
import { THINKING_LEVELS } from '../src/thinking.ts';

const baseDraft = {
  models: ['magpie/cheap'],
  thinkingLevels: ['low', 'medium', 'high'] as ('off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max')[],
  contextWindow: 100_000,
};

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

test('policy wizard: renders English field labels model/thinking/contextWindow', () => {
  const state = createPolicyWizardState(baseDraft, ['magpie/cheap', 'magpie/other']);
  const lines = renderPolicyWizard(state);
  assert.match(lines[0]!, /pi-hc-settings/);
  assert.equal(lines.some((line) => line.startsWith('> model: magpie/cheap')), true);
  assert.match(lines.join('\n'), /thinking: 自定义（low, medium, high）/);
  assert.match(lines.join('\n'), /contextWindow: 100000/);
  const ceilingState = createPolicyWizardState(
    { ...baseDraft, thinkingLevels: ['off', 'minimal', 'low', 'medium', 'high'] },
    [],
  );
  assert.match(renderPolicyWizard(ceilingState).join('\n'), /thinking: <= high（off, minimal, low, medium, high）/);
});

test('policy wizard: toggling models keeps the cursor on the same row (no reset to top)', () => {
  let state = createPolicyWizardState(baseDraft, ['magpie/cheap', 'magpie/other', 'magpie/third']);
  assert.deepEqual(wizardModelOptions(state), ['magpie/cheap', 'magpie/other', 'magpie/third']);
  // Enter opens the model screen; the cursor starts on the currently selected model.
  let step = reducePolicyWizard(state, { type: 'confirm' });
  state = step.state;
  assert.equal(state.screen, 'model');
  assert.equal(state.modelCursor, 0);
  // Move down to the second model and toggle it on; cursor must stay on row 1.
  state = run(state, { type: 'down' }, { type: 'confirm' }).state;
  assert.equal(state.screen, 'model');
  assert.equal(state.modelCursor, 1, 'cursor stays on the toggled row');
  assert.deepEqual(state.draft.models, ['magpie/cheap', 'magpie/other']);
  // Space also toggles in place without jumping.
  state = run(state, { type: 'text', data: ' ' }).state;
  assert.equal(state.modelCursor, 1);
  assert.deepEqual(state.draft.models, ['magpie/cheap']);
  // Toggle third on, then render: pointer must be on the third row, not the first.
  state = run(state, { type: 'down' }, { type: 'confirm' }).state;
  assert.equal(state.modelCursor, 2);
  assert.deepEqual(state.draft.models, ['magpie/cheap', 'magpie/third']);
  const lines = renderPolicyWizard(state);
  assert.equal(lines.some((line) => line.startsWith('> [x] magpie/third')), true);
  assert.equal(lines.some((line) => line.startsWith('  [ ] magpie/other')), true);
  // Escape returns to the main menu with its cursor preserved (still on the model row).
  step = reducePolicyWizard(state, { type: 'cancel' });
  state = step.state;
  assert.equal(state.screen, 'main');
  assert.equal(state.mainCursor, 0);
  assert.equal(step.outcome, undefined);
});

test('policy wizard: configured models stay listed when not in the scoped set', () => {
  let state = createPolicyWizardState(
    { models: ['custom/old'], thinkingLevels: ['high'], contextWindow: null },
    ['scoped/new'],
  );
  assert.deepEqual(wizardModelOptions(state), ['custom/old', 'scoped/new']);
  state = run(state, { type: 'confirm' }).state;
  assert.equal(state.modelCursor, 0);
  // Toggling the configured model off keeps its row (and cursor) in place so it can be re-enabled.
  state = run(state, { type: 'confirm' }).state;
  assert.equal(state.screen, 'model');
  assert.equal(state.modelCursor, 0);
  assert.deepEqual(state.draft.models, []);
  assert.deepEqual(wizardModelOptions(state), ['custom/old', 'scoped/new']);
  assert.equal(renderPolicyWizard(state).some((line) => line.startsWith('> [ ] custom/old')), true);
  state = run(state, { type: 'confirm' }).state;
  assert.deepEqual(state.draft.models, ['custom/old']);
});

test('policy wizard: main cursor is retained across sub-screens', () => {
  let state = createPolicyWizardState(baseDraft, ['magpie/cheap', 'magpie/other']);
  // Move main cursor to thinking (index 1) and open it.
  state = run(state, { type: 'down' }, { type: 'confirm' }).state;
  assert.equal(state.screen, 'thinking');
  // Choose high (currently cursor at high because ceiling is high); returns to main on thinking row.
  state = run(state, { type: 'confirm' }).state;
  assert.equal(state.screen, 'main');
  assert.equal(state.mainCursor, 1, 'main cursor stays on thinking instead of jumping to top');
  // Move to contextWindow, open it and return with Esc; main cursor must stay on that row.
  state = run(state, { type: 'down' }, { type: 'confirm' }).state;
  assert.equal(state.screen, 'context');
  state = run(state, { type: 'cancel' }).state;
  assert.equal(state.screen, 'main');
  assert.equal(state.mainCursor, 2);
  const lines = renderPolicyWizard(state);
  assert.equal(lines.some((line) => line.startsWith('> contextWindow:')), true);
});

test('policy wizard: thinking selection is a strength ceiling allowing every level below it', () => {
  let state = createPolicyWizardState({ ...baseDraft, thinkingLevels: ['high'] }, []);
  state = run(state, { type: 'down' }, { type: 'confirm' }).state;
  assert.equal(state.screen, 'thinking');
  assert.equal(state.thinkingCursor, THINKING_LEVELS.indexOf('high'));
  const thinkingLines = renderPolicyWizard(state);
  assert.equal(thinkingLines.some((line) => line.startsWith('> high (当前)')), true);

  // Move to max and confirm → off..max, then save.
  state = run(state, { type: 'down' }, { type: 'down' }, { type: 'confirm' }).state;
  assert.deepEqual(state.draft.thinkingLevels, THINKING_LEVELS);
  assert.equal(state.screen, 'main');
  assert.equal(state.mainCursor, 1);

  // Reopen, pick low → only off/minimal/low remain allowed, then save.
  state = run(state, { type: 'confirm' }, { type: 'up' }, { type: 'up' }, { type: 'up' }, { type: 'up' }, { type: 'confirm' }).state;
  assert.deepEqual(state.draft.thinkingLevels, ['off', 'minimal', 'low']);
  const saved = run(state, { type: 'down' }, { type: 'down' }, { type: 'confirm' });
  assert.equal(saved.outcome?.kind, 'save');
  if (saved.outcome?.kind === 'save') {
    assert.deepEqual(saved.outcome.policy.thinkingLevels, ['off', 'minimal', 'low']);
    assert.deepEqual(saved.outcome.policy.models, ['magpie/cheap']);
  }
});

test('policy wizard: context input validates, supports none, and return keeps main cursor', () => {
  let state = createPolicyWizardState(baseDraft, []);
  state = run(state, { type: 'down' }, { type: 'down' }, { type: 'confirm' }).state;
  assert.equal(state.screen, 'context');
  assert.equal(state.contextInput, '100000');
  // Clear and type an invalid value.
  for (let i = 0; i < 6; i += 1) state = run(state, { type: 'backspace' }).state;
  assert.equal(state.contextInput, '');
  state = run(state, { type: 'text', data: '0' }, { type: 'confirm' }).state;
  assert.equal(state.screen, 'context');
  assert.match(state.error ?? '', /contextWindow/);
  // Fix with none → unlimited.
  for (let i = 0; i < 1; i += 1) state = run(state, { type: 'backspace' }).state;
  state = run(state, { type: 'text', data: 'none' }, { type: 'confirm' }).state;
  assert.equal(state.screen, 'main');
  assert.equal(state.mainCursor, 2);
  assert.equal(state.draft.contextWindow, null);
  assert.match(renderPolicyWizard(state).join('\n'), /contextWindow: 不限制/);
});

test('policy wizard: manual model input row and save validation', () => {
  let state = createPolicyWizardState({ ...baseDraft, models: [] }, []);
  // No candidates → Enter on model opens the text input directly.
  state = run(state, { type: 'confirm' }).state;
  assert.equal(state.screen, 'model-input');
  state = run(state, { type: 'text', data: 'magpie/one, magpie/two' }, { type: 'confirm' }).state;
  assert.equal(state.screen, 'main');
  assert.deepEqual(state.draft.models, ['magpie/one', 'magpie/two']);

  // With candidates, the "+ 手动输入..." row is the last row.
  state = createPolicyWizardState({ ...baseDraft, models: [] }, ['magpie/candidate']);
  state = run(state, { type: 'confirm' }).state;
  assert.equal(state.screen, 'model');
  state = run(state, { type: 'down' }, { type: 'confirm' }).state;
  assert.equal(state.screen, 'model-input');
  assert.match(renderPolicyWizard(state).join('\n'), /model — 输入允许的模型/);

  // Empty model selection blocks saving with an error without leaving main.
  state = createPolicyWizardState({ models: [], thinkingLevels: ['high'], contextWindow: null }, []);
  const blocked = run(state, { type: 'down' }, { type: 'down' }, { type: 'down' }, { type: 'confirm' });
  assert.equal(blocked.outcome, undefined);
  assert.match(blocked.state.error ?? '', /至少选择一个允许的模型/);
  const emptyThinking = run(
    createPolicyWizardState({ models: ['a/b'], thinkingLevels: [], contextWindow: null }, []),
    { type: 'down' }, { type: 'down' }, { type: 'down' }, { type: 'confirm' },
  );
  assert.match(emptyThinking.state.error ?? '', /thinking/);
});

test('policy wizard: cancelling manual input returns to main when there are no candidates', () => {
  let state = createPolicyWizardState({ ...baseDraft, models: [] }, []);
  state = run(state, { type: 'confirm' }).state;
  assert.equal(state.screen, 'model-input');
  state = run(state, { type: 'cancel' }).state;
  assert.equal(state.screen, 'main');
  assert.equal(state.mainCursor, 0);
});

test('policy wizard: delete and cancel outcomes and long model list windowing', () => {
  const state = createPolicyWizardState(baseDraft, []);
  const deleted = run(state, { type: 'up' }, { type: 'confirm' }); // up wraps to last (cancel)?? adjust: delete is index 4
  assert.equal(deleted.outcome?.kind, 'cancel');
  const del = run(state, { type: 'down' }, { type: 'down' }, { type: 'down' }, { type: 'down' }, { type: 'confirm' });
  assert.equal(del.outcome?.kind, 'delete');

  const many = Array.from({ length: 20 }, (_, index) => `vendor/model-${String(index).padStart(2, '0')}`);
  let big = createPolicyWizardState({ models: ['vendor/model-00'], thinkingLevels: ['high'], contextWindow: null }, many);
  big = run(big, { type: 'confirm' }, { type: 'down' }, { type: 'down' }, { type: 'confirm' }).state;
  big = run(big, ...Array.from({ length: 12 }, () => ({ type: 'down' as const }))).state;
  const lines = renderPolicyWizard(big);
  assert.equal(lines.some((line) => line.includes('… (')), true);
  const cursor = big.modelCursor;
  const expectedModel = wizardModelOptions(big)[cursor];
  if (expectedModel) {
    assert.equal(lines.some((line) => line.startsWith('> ') && line.includes(expectedModel)), true, 'cursor row remains visible');
  }
});
