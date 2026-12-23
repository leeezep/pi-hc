/** `/pi-hc-settings`: argument parsing, per-harness persistence, interactive TUI adapter and host registration. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import type { HarnessDefinition } from '../src/harness.ts';
import {
  SUBAGENT_POLICY_COMMAND,
  availableModelIdsFromContext,
  commandHelpText,
  completePolicyCommandArgs,
  formatPolicyStatus,
  parsePolicyCommandArgs,
  registerSubagentPolicyCommand,
  runSubagentPolicyCommand,
  type PolicyCommandContext,
  type PolicyCommandUi,
  type SubagentPolicyCommandDeps,
} from '../src/subagent-policy-command.ts';
import { parseSubagentPolicySettings, parseSubagentSettings } from '../src/subagent-policy.ts';
import type { PolicyWizardOutcome, PolicyWizardState } from '../src/subagent-policy-ui.ts';
import { fakePi } from './test-utils.ts';

const PI_HARNESS: HarnessDefinition = {
  id: 'pi', name: 'Pi', kind: 'pi', firstClass: true, run: [], supportsModel: true, modelSource: 'pi', source: 'pi',
  ready: { type: 'terminal-live' },
};
const CODEFREE_HARNESS: HarnessDefinition = {
  id: 'codefree-o', name: 'CodeFree-O', kind: 'external', firstClass: false, run: ['codefree-o'],
  supportsModel: true, modelSource: 'plugin', source: 'plugin', model: { flag: '-m' },
  ready: { type: 'osc-idle', app: 'codefree-o' },
};
const CODEX_HARNESS: HarnessDefinition = {
  id: 'codex', name: 'Codex', kind: 'external', firstClass: false, run: ['codex', '--no-daemon'],
  supportsModel: false, modelSource: 'none', source: 'plugin', model: null, ready: { type: 'terminal-live' },
};
const TEST_HARNESSES = [PI_HARNESS, CODEFREE_HARNESS, CODEX_HARNESS];
const CODEFREE_MODELS = ['codefree/DeepSeek-V4.1-Flash-1214-TokenPlan', 'codefree/GLM-5.3-TokenPlan'];

const configuredSettings = {
  'pi-hc': {
    subagent: {
      harnesses: {
        pi: {
          models: ['magpie/cheap', 'magpie/other'],
          thinkingLevels: ['off', 'minimal', 'low', 'medium', 'high'],
          contextWindow: 100_000,
        },
      },
    },
  },
};

interface Notice { message: string; type?: string }

function createUi(confirms: boolean[] = []) {
  const notices: Notice[] = [];
  const confirmCalls: Array<{ title: string; message: string }> = [];
  const queue = [...confirms];
  const ui: PolicyCommandUi = {
    async confirm(title, message) {
      confirmCalls.push({ title, message });
      return queue.shift() ?? false;
    },
    notify(message, type) {
      notices.push({ message, ...(type ? { type } : {}) });
    },
  };
  return { ui, notices, confirmCalls };
}

function makeContext(ui: PolicyCommandUi, over: Partial<PolicyCommandContext> = {}): PolicyCommandContext {
  return {
    cwd: over.cwd ?? process.cwd(),
    hasUI: over.hasUI ?? true,
    ui,
    projectTrusted: over.projectTrusted ?? false,
    ...(over.availableModels !== undefined ? { availableModels: over.availableModels } : {}),
    ...(over.reload !== undefined ? { reload: over.reload } : {}),
    ...(over.runWizard !== undefined ? { runWizard: over.runWizard } : {}),
  };
}

function setupDirs(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), 'pi-hc-policy-cmd-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agentDir = join(root, 'agent');
  const cwd = join(root, 'repo');
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  return { root, agentDir, cwd, systemSettings: join(agentDir, 'settings.json'), projectSettings: join(cwd, '.pi', 'settings.json') };
}

function makeDeps(
  dirs: ReturnType<typeof setupDirs>,
  getSettings: () => unknown,
  over: Partial<SubagentPolicyCommandDeps> = {},
): SubagentPolicyCommandDeps {
  return {
    getSettings,
    env: { PI_CODING_AGENT_DIR: dirs.agentDir },
    harnesses: TEST_HARNESSES,
    listModels: async () => CODEFREE_MODELS,
    ...over,
  };
}

test('pi-hc-settings: parses per-harness actions, strength ceilings and rejects malformed input', () => {
  assert.deepEqual(parsePolicyCommandArgs(''), { kind: 'interactive' });
  assert.deepEqual(parsePolicyCommandArgs('  show '), { kind: 'show' });
  assert.deepEqual(parsePolicyCommandArgs('show codefree-o'), { kind: 'show', harness: 'codefree-o' });
  assert.deepEqual(parsePolicyCommandArgs('--harness codefree-o'), { kind: 'interactive', harness: 'codefree-o' });
  assert.deepEqual(parsePolicyCommandArgs('help'), { kind: 'help' });
  assert.deepEqual(parsePolicyCommandArgs('harnesses'), { kind: 'harnesses' });
  assert.deepEqual(parsePolicyCommandArgs('harness list'), { kind: 'harnesses' });
  assert.deepEqual(parsePolicyCommandArgs('harness codefree-o'), { kind: 'show', harness: 'codefree-o' });
  assert.deepEqual(parsePolicyCommandArgs('reset'), { kind: 'reset' });
  assert.deepEqual(parsePolicyCommandArgs('reset codefree-o'), { kind: 'reset', harness: 'codefree-o' });
  assert.deepEqual(parsePolicyCommandArgs('model magpie/cheap'), { kind: 'set', harness: 'pi', patch: { models: ['magpie/cheap'] } });
  assert.deepEqual(parsePolicyCommandArgs('model codefree/a --harness codefree-o'), {
    kind: 'set', harness: 'codefree-o', patch: { models: ['codefree/a'] },
  });
  assert.deepEqual(parsePolicyCommandArgs('models magpie/cheap, magpie/other'), {
    kind: 'set', harness: 'pi', patch: { models: ['magpie/cheap', 'magpie/other'] },
  });
  assert.deepEqual(parsePolicyCommandArgs('thinking high'), {
    kind: 'set', harness: 'pi', patch: { thinkingLevels: ['off', 'minimal', 'low', 'medium', 'high'] },
  });
  assert.deepEqual(parsePolicyCommandArgs('thinking off'), {
    kind: 'set', harness: 'pi', patch: { thinkingLevels: ['off'] },
  });
  assert.deepEqual(parsePolicyCommandArgs('context 200000'), { kind: 'set', harness: 'pi', patch: { contextWindow: 200_000 } });
  assert.deepEqual(parsePolicyCommandArgs('context none'), { kind: 'set', harness: 'pi', patch: { contextWindow: null } });
  assert.deepEqual(parsePolicyCommandArgs('set model=magpie/cheap thinking=medium'), {
    kind: 'set', harness: 'pi', patch: { models: ['magpie/cheap'], thinkingLevels: ['off', 'minimal', 'low', 'medium'] },
  });
  assert.deepEqual(parsePolicyCommandArgs('set harness=codefree-o model=codefree/a'), {
    kind: 'set', harness: 'codefree-o', patch: { models: ['codefree/a'] },
  });

  for (const [input, pattern] of [
    ['model magpie/a,magpie/b', /exactly one provider\/model id/],
    ['model', /at least one provider\/model id/],
    ['thinking', /expected one thinking level/],
    ['thinking low,high', /single thinking level/],
    ['thinking turbo', /invalid thinking level "turbo"/],
    ['context zero', /positive integer/],
    ['context 0', /positive integer/],
    ['set', /usage:/],
    ['set models=magpie/cheap foo=bar', /unknown setting "foo"/],
    ['set models=magpie/cheap context=bad', /positive integer/],
    ['set harness= model=magpie/a', /expected key=value assignment/],
    ['show --harness codefree-o codefree-o', /not both/],
    ['model x --harness', /--harness requires/],
    ['wat', /unknown pi-hc-settings action "wat"/],
  ] as Array<[string, RegExp]>) {
    const parsed = parsePolicyCommandArgs(input);
    assert.equal(parsed.kind, 'invalid', input);
    if (parsed.kind === 'invalid') assert.match(parsed.error, pattern);
  }

  assert.match(commandHelpText(), /^\/pi-hc-settings/);
  assert.match(commandHelpText(), /该等级及以下都允许/);
  assert.match(commandHelpText(), /harnesses/);
  assert.match(commandHelpText(), /破坏性变更/);
  assert.equal(SUBAGENT_POLICY_COMMAND, 'pi-hc-settings');
  const completions = completePolicyCommandArgs('mo');
  assert.deepEqual(completions?.map((item) => item.value), ['model', 'models']);
  assert.deepEqual(completePolicyCommandArgs('h')?.map((item) => item.value), ['harnesses', 'help']);
  assert.equal(completePolicyCommandArgs('model '), null);
  assert.ok((completePolicyCommandArgs('')?.length ?? 0) >= 8);
});

test('pi-hc-settings: non-interactive Pi edits preserve other keys, write harnesses.pi, and reload', async (t) => {
  const dirs = setupDirs(t);
  writeFileSync(dirs.systemSettings, JSON.stringify({
    defaultProvider: 'magpie',
    'pi-hc': { maxThinking: 'high' },
  }, null, 2));
  const { ui, notices } = createUi();
  let reloads = 0;
  const ctx = makeContext(ui, { cwd: dirs.cwd, reload: async () => { reloads += 1; } });
  let effectiveSettings: unknown = { 'pi-hc': { maxThinking: 'high' } };
  const deps = makeDeps(dirs, () => effectiveSettings);
  const refresh = (): void => { effectiveSettings = JSON.parse(readFileSync(dirs.systemSettings, 'utf8')); };

  await runSubagentPolicyCommand(deps, 'set model=magpie/cheap thinking=medium context=100000', ctx);
  assert.equal(reloads, 1);
  const saved = JSON.parse(readFileSync(dirs.systemSettings, 'utf8')) as Record<string, unknown>;
  assert.equal(saved.defaultProvider, 'magpie');
  assert.deepEqual((saved['pi-hc'] as Record<string, unknown>).maxThinking, 'high');
  const root = (saved['pi-hc'] as Record<string, unknown>).subagent as Record<string, unknown>;
  const harnesses = root.harnesses as Record<string, unknown>;
  const section = harnesses.pi as Record<string, unknown>;
  assert.equal(section.model, 'magpie/cheap', 'single model is stored under model');
  assert.equal('models' in section, false);
  assert.deepEqual(section.thinkingLevels, ['off', 'minimal', 'low', 'medium']);
  assert.equal(section.contextWindow, 100_000);
  assert.match(notices.at(-1)!.message, /已保存 harness "pi" 的 pi-hc\.subagent 策略/);
  assert.match(notices.at(-1)!.message, new RegExp(`${dirs.systemSettings.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}（系统级）`));
  refresh();

  await runSubagentPolicyCommand(deps, 'model magpie/other', ctx);
  refresh();
  let effective = parseSubagentPolicySettings(JSON.parse(readFileSync(dirs.systemSettings, 'utf8')));
  assert.equal(effective.ok, true);
  if (effective.ok) {
    assert.deepEqual(effective.policy, {
      models: ['magpie/other'],
      thinkingLevels: ['off', 'minimal', 'low', 'medium'],
      contextWindow: 100_000,
    });
  }
  await runSubagentPolicyCommand(deps, 'thinking high', ctx);
  refresh();
  await runSubagentPolicyCommand(deps, 'context none', ctx);
  effective = parseSubagentPolicySettings(JSON.parse(readFileSync(dirs.systemSettings, 'utf8')));
  assert.equal(effective.ok, true);
  if (effective.ok) {
    assert.deepEqual(effective.policy, {
      models: ['magpie/other'],
      thinkingLevels: ['off', 'minimal', 'low', 'medium', 'high'],
      contextWindow: null,
    });
  }
  assert.equal(reloads, 4);
});

test('pi-hc-settings: configures external harness models per harness and rejects Pi-only fields', async (t) => {
  const dirs = setupDirs(t);
  writeFileSync(dirs.systemSettings, JSON.stringify(configuredSettings, null, 2));
  let effectiveSettings: unknown = structuredClone(configuredSettings);
  const deps = makeDeps(dirs, () => effectiveSettings);
  const refresh = (): void => { effectiveSettings = JSON.parse(readFileSync(dirs.systemSettings, 'utf8')); };
  let reloads = 0;
  const ctx = (ui: PolicyCommandUi) => makeContext(ui, { cwd: dirs.cwd, reload: async () => { reloads += 1; } });

  const set = createUi();
  await runSubagentPolicyCommand(deps, 'model codefree/a --harness codefree-o', ctx(set.ui));
  assert.equal(reloads, 1);
  let parsed = parseSubagentSettings(JSON.parse(readFileSync(dirs.systemSettings, 'utf8')));
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.deepEqual(parsed.settings.external['codefree-o'], { models: ['codefree/a'] });
    assert.deepEqual(parsed.settings.pi?.models, ['magpie/cheap', 'magpie/other'], 'Pi policy is preserved');
  }
  assert.match(set.notices.at(-1)!.message, /已保存 harness "codefree-o"/);
  refresh();

  await runSubagentPolicyCommand(deps, 'set harness=codefree-o models=codefree/a,codefree/b', ctx(createUi().ui));
  parsed = parseSubagentSettings(JSON.parse(readFileSync(dirs.systemSettings, 'utf8')));
  assert.equal(parsed.ok, true);
  if (parsed.ok) assert.deepEqual(parsed.settings.external['codefree-o'], { models: ['codefree/a', 'codefree/b'] });
  refresh();

  const rejectThinking = createUi();
  await runSubagentPolicyCommand(deps, 'thinking high --harness codefree-o', ctx(rejectThinking.ui));
  assert.equal(rejectThinking.notices.at(-1)!.type, 'error');
  assert.match(rejectThinking.notices.at(-1)!.message, /thinking\/contextWindow 仅适用于 pi harness/);
  assert.equal(reloads, 2, 'rejected external edit does not reload');

  const rejectGeneric = createUi();
  await runSubagentPolicyCommand(deps, 'model codex/a --harness codex', ctx(rejectGeneric.ui));
  assert.equal(rejectGeneric.notices.at(-1)!.type, 'error');
  assert.match(rejectGeneric.notices.at(-1)!.message, /不支持模型配置/);

  const unknown = createUi();
  await runSubagentPolicyCommand(deps, 'model x/y --harness nope', ctx(unknown.ui));
  assert.equal(unknown.notices.at(-1)!.type, 'error');
  assert.match(unknown.notices.at(-1)!.message, /unknown harness "nope"/);
});

test('pi-hc-settings: rejects incomplete or invalid edits without touching settings', async (t) => {
  const dirs = setupDirs(t);
  const { ui, notices } = createUi();
  let reloads = 0;
  const ctx = makeContext(ui, { cwd: dirs.cwd, reload: async () => { reloads += 1; } });
  const deps = makeDeps(dirs, () => ({}));

  await runSubagentPolicyCommand(deps, 'model magpie/cheap', ctx);
  assert.equal(existsSync(dirs.systemSettings), false, 'incomplete policy is not saved');
  assert.equal(reloads, 0);
  assert.match(notices.at(-1)!.message, /无法保存策略/);
  assert.match(notices.at(-1)!.message, /thinkingLevels/);
  assert.equal(notices.at(-1)!.type, 'error');

  await runSubagentPolicyCommand(deps, 'bogus', ctx);
  assert.match(notices.at(-1)!.message, /unknown pi-hc-settings action/);
  assert.equal(existsSync(dirs.systemSettings), false);

  await runSubagentPolicyCommand(deps, 'show', ctx);
  assert.match(notices.at(-1)!.message, /未配置/);
  assert.ok(notices.at(-1)!.message.includes(dirs.systemSettings));
  assert.match(notices.at(-1)!.message, /\/pi-hc-settings/);
  assert.equal(reloads, 0);
});

test('pi-hc-settings: harnesses/show expose per-harness state and legacy flat policy is invalid', async (t) => {
  const dirs = setupDirs(t);
  const deps = makeDeps(dirs, () => configuredSettings);
  const listed = createUi();
  await runSubagentPolicyCommand(deps, 'harnesses', makeContext(listed.ui, { cwd: dirs.cwd }));
  const listText = listed.notices.at(-1)!.message;
  assert.match(listText, /pi — Pi \[一等公民\]/);
  assert.match(listText, /codefree-o — CodeFree-O \[二等公民\]/);
  assert.match(listText, /codex — Codex \[二等公民, 无模型配置\]/);

  const shown = createUi();
  await runSubagentPolicyCommand(deps, 'show codefree-o', makeContext(shown.ui, { cwd: dirs.cwd }));
  assert.match(shown.notices.at(-1)!.message, /codefree-o 未配置（可选/);

  const legacy = createUi();
  await runSubagentPolicyCommand(makeDeps(dirs, () => ({
    'pi-hc': { subagent: { models: ['magpie/cheap'], thinkingLevels: ['high'] } },
  })), 'show', makeContext(legacy.ui, { cwd: dirs.cwd }));
  assert.match(legacy.notices.at(-1)!.message, /策略无效.*legacy flat pi-hc\.subagent settings are no longer supported/);
});

test('pi-hc-settings: reset confirms, removes only the targeted harness (or all), and reports reload failures', async (t) => {
  const dirs = setupDirs(t);
  const both = {
    'pi-hc': {
      subagent: {
        harnesses: {
          pi: configuredSettings['pi-hc'].subagent.harnesses.pi,
          'codefree-o': { model: 'codefree/a' },
        },
      },
      maxDepth: 2,
    },
  };
  writeFileSync(dirs.systemSettings, JSON.stringify({
    defaultModel: 'auto/deepseek-v4.1-flash',
    ...both,
  }, null, 2));
  let reloads = 0;
  const deps = makeDeps(dirs, () => both);

  const declined = createUi([false]);
  await runSubagentPolicyCommand(deps, 'reset codefree-o', makeContext(declined.ui, {
    cwd: dirs.cwd,
    reload: async () => { reloads += 1; },
  }));
  assert.equal(reloads, 0);
  assert.match(declined.notices.at(-1)!.message, /已取消/);
  assert.match(declined.confirmCalls.at(-1)!.title, /harness "codefree-o"/);
  assert.equal(existsSync(dirs.systemSettings), true);

  const removeExternal = createUi([true]);
  await runSubagentPolicyCommand(deps, 'reset codefree-o', makeContext(removeExternal.ui, {
    cwd: dirs.cwd,
    reload: async () => { reloads += 1; },
  }));
  assert.equal(reloads, 1);
  const saved = parseSubagentSettings(JSON.parse(readFileSync(dirs.systemSettings, 'utf8')));
  assert.equal(saved.ok, true);
  if (saved.ok) {
    assert.equal(saved.settings.pi?.models[0], 'magpie/cheap');
    assert.deepEqual(saved.settings.external, {});
  }

  writeFileSync(dirs.systemSettings, JSON.stringify({
    defaultModel: 'auto/deepseek-v4.1-flash',
    ...both,
  }, null, 2));
  const accepted = createUi([true]);
  const ctx = makeContext(accepted.ui, {
    cwd: dirs.cwd,
    reload: async () => { reloads += 1; throw new Error('busy'); },
  });
  await runSubagentPolicyCommand(deps, 'reset', ctx);
  assert.equal(reloads, 2);
  assert.match(accepted.confirmCalls.at(-1)!.title, /删除全部 pi-hc\.subagent 策略/);
  const raw = JSON.parse(readFileSync(dirs.systemSettings, 'utf8')) as Record<string, unknown>;
  assert.equal(raw.defaultModel, 'auto/deepseek-v4.1-flash');
  assert.deepEqual(raw['pi-hc'], { maxDepth: 2 });
  assert.match(accepted.notices.at(-1)!.message, /策略已保存，但自动重载失败/);
  assert.match(accepted.notices.at(-1)!.message, /\/reload/);
  assert.equal(accepted.notices.at(-1)!.type, 'warning');
});

test('pi-hc-settings: a trusted project override is written back instead of the system file', async (t) => {
  const dirs = setupDirs(t);
  mkdirSync(join(dirs.cwd, '.pi'), { recursive: true });
  const projectPolicy = {
    'pi-hc': {
      subagent: {
        harnesses: {
          pi: {
            model: 'magpie/project-old',
            thinkingLevels: ['off', 'minimal', 'low', 'medium'],
            contextWindow: 50_000,
          },
        },
      },
    },
  };
  writeFileSync(dirs.projectSettings, JSON.stringify(projectPolicy, null, 2));
  let reloads = 0;
  const { ui } = createUi();
  const ctx = makeContext(ui, {
    cwd: dirs.cwd,
    projectTrusted: true,
    reload: async () => { reloads += 1; },
  });
  const deps = makeDeps(dirs, () => projectPolicy);

  await runSubagentPolicyCommand(deps, 'model magpie/project-new', ctx);
  assert.equal(reloads, 1);
  assert.equal(existsSync(dirs.systemSettings), false, 'system settings are not created when project overrides');
  const parsed = parseSubagentPolicySettings(JSON.parse(readFileSync(dirs.projectSettings, 'utf8')));
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.deepEqual(parsed.policy, {
      models: ['magpie/project-new'],
      thinkingLevels: ['off', 'minimal', 'low', 'medium'],
      contextWindow: 50_000,
    });
  }

  const untrusted = createUi();
  await runSubagentPolicyCommand(deps, 'model magpie/system-new', makeContext(untrusted.ui, {
    cwd: dirs.cwd,
    projectTrusted: false,
    reload: async () => { reloads += 1; },
  }));
  assert.equal(existsSync(dirs.systemSettings), true);
  const systemSaved = parseSubagentPolicySettings(JSON.parse(readFileSync(dirs.systemSettings, 'utf8')));
  assert.equal(systemSaved.ok, true);
  if (systemSaved.ok) assert.deepEqual(systemSaved.policy.models, ['magpie/system-new']);
});

test('pi-hc-settings: interactive flow uses runWizard outcomes (Pi and external harness save/delete/cancel)', async (t) => {
  const dirs = setupDirs(t);
  let effectiveSettings: unknown = structuredClone(configuredSettings);
  const deps = makeDeps(dirs, () => effectiveSettings);
  const refresh = (): void => { effectiveSettings = JSON.parse(readFileSync(dirs.systemSettings, 'utf8')); };
  let reloads = 0;

  const cancelled = createUi();
  await runSubagentPolicyCommand(deps, '', makeContext(cancelled.ui, {
    cwd: dirs.cwd,
    runWizard: async () => ({ kind: 'cancel' }),
    reload: async () => { reloads += 1; },
  }));
  assert.equal(reloads, 0);
  assert.equal(existsSync(dirs.systemSettings), false);

  let seen: PolicyWizardState | undefined;
  const saved = createUi();
  await runSubagentPolicyCommand(deps, '', makeContext(saved.ui, {
    cwd: dirs.cwd,
    availableModels: ['magpie/cheap', 'magpie/other'],
    runWizard: async (state) => {
      seen = state;
      return {
        kind: 'save',
        harnessId: 'pi',
        policy: { models: ['magpie/other'], thinkingLevels: ['off', 'minimal', 'low'], contextWindow: 64_000 },
      };
    },
    reload: async () => { reloads += 1; },
  }));
  assert.equal(seen?.screen, 'main');
  assert.equal(seen?.activeHarness, 'pi');
  assert.deepEqual(seen?.harnesses.find((harness) => harness.id === 'pi')?.availableModels, ['magpie/cheap', 'magpie/other']);
  assert.deepEqual(seen?.harnesses.find((harness) => harness.id === 'codefree-o')?.availableModels, CODEFREE_MODELS);
  assert.equal(seen?.harnesses.find((harness) => harness.id === 'codex')?.supportsModel, false);
  assert.equal(reloads, 1);
  const parsed = parseSubagentPolicySettings(JSON.parse(readFileSync(dirs.systemSettings, 'utf8')));
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.deepEqual(parsed.policy, {
      models: ['magpie/other'],
      thinkingLevels: ['off', 'minimal', 'low'],
      contextWindow: 64_000,
    });
  }
  refresh();

  // Save an external harness policy; the Pi harness stays configured.
  let externalSeen: PolicyWizardState | undefined;
  await runSubagentPolicyCommand(deps, '--harness codefree-o', makeContext(createUi().ui, {
    cwd: dirs.cwd,
    runWizard: async (state) => {
      externalSeen = state;
      return { kind: 'save', harnessId: 'codefree-o', policy: { models: ['codefree/a', 'codefree/b'] } };
    },
    reload: async () => { reloads += 1; },
  }));
  assert.equal(externalSeen?.activeHarness, 'codefree-o', '--harness opens the wizard on the requested harness');
  let both = parseSubagentSettings(JSON.parse(readFileSync(dirs.systemSettings, 'utf8')));
  assert.equal(both.ok, true);
  if (both.ok) {
    assert.deepEqual(both.settings.external['codefree-o'], { models: ['codefree/a', 'codefree/b'] });
    assert.deepEqual(both.settings.pi?.models, ['magpie/other']);
  }
  refresh();

  // Delete the external harness with confirmation.
  const deleted = createUi([true]);
  await runSubagentPolicyCommand(deps, '', makeContext(deleted.ui, {
    cwd: dirs.cwd,
    runWizard: async () => ({ kind: 'delete', harnessId: 'codefree-o' }),
    reload: async () => { reloads += 1; },
  }));
  assert.equal(reloads, 3);
  assert.match(deleted.confirmCalls.at(-1)!.title, /harness "codefree-o"/);
  both = parseSubagentSettings(JSON.parse(readFileSync(dirs.systemSettings, 'utf8')));
  assert.equal(both.ok, true);
  if (both.ok) assert.deepEqual(both.settings.external, {});
  refresh();

  // Declined delete confirm re-opens the wizard; the second outcome is cancel.
  let wizardRuns = 0;
  const declinedDelete = createUi([false]);
  await runSubagentPolicyCommand(deps, '', makeContext(declinedDelete.ui, {
    cwd: dirs.cwd,
    runWizard: async () => {
      wizardRuns += 1;
      return wizardRuns === 1
        ? { kind: 'delete', harnessId: 'pi' }
        : { kind: 'cancel' };
    },
    reload: async () => { reloads += 1; },
  }));
  assert.equal(wizardRuns, 2);
  assert.equal(reloads, 3, 'declined delete does not persist or reload');
  assert.equal(parseSubagentPolicySettings(JSON.parse(readFileSync(dirs.systemSettings, 'utf8'))).ok, true);
});

/** Minimal fake for `ctx.ui.custom`: drives the component with symbolic key names. */
function createHostCustomDriver() {
  interface FakeComponent { render(width: number): string[]; handleInput(data: string): void }
  let component: FakeComponent | null = null;
  const keymap: Record<string, string> = {
    up: 'tui.select.up',
    down: 'tui.select.down',
    pageUp: 'tui.select.pageUp',
    pageDown: 'tui.select.pageDown',
    enter: 'tui.select.confirm',
    esc: 'tui.select.cancel',
    backspace: 'tui.editor.deleteCharBackward',
  };
  const custom = <T,>(factory: unknown): Promise<T> => new Promise<T>((resolve, reject) => {
    try {
      const build = factory as (
        tui: { requestRender(): void },
        theme: { fg(_color: string, text: string): string },
        keybindings: { matches(data: string, id: string): boolean },
        done: (value: T) => void,
      ) => FakeComponent;
      component = build(
        { requestRender() {} },
        { fg: (_color, text) => text },
        { matches: (data, id) => keymap[data] === id },
        (value) => resolve(value),
      );
    } catch (error) {
      reject(error);
    }
  });
  return {
    custom,
    async ready(): Promise<void> {
      for (let attempts = 0; attempts < 100 && !component; attempts += 1) {
        await new Promise<void>((resolve) => { setImmediate(resolve); });
      }
      assert.ok(component, 'wizard component is mounted');
    },
    send(data: string): void {
      assert.ok(component, 'wizard component is mounted');
      component.handleInput(data);
    },
    render(width = 100): string[] {
      assert.ok(component, 'wizard component is mounted');
      return component.render(width);
    },
  };
}

function makeHostContext(driver: ReturnType<typeof createHostCustomDriver>, over: {
  cwd: string;
  notices: Notice[];
  onReload: () => void;
  projectTrusted?: boolean;
  scopedModels?: Array<{ model: { provider: string; id: string } }>;
  modelRegistry?: { getAvailable: () => Array<{ provider: string; id: string }> };
}): ExtensionCommandContext {
  return {
    cwd: over.cwd,
    hasUI: true,
    mode: 'tui',
    ui: {
      custom: driver.custom,
      confirm: async () => true,
      notify: (message: string, type?: string) => { over.notices.push({ message, ...(type ? { type } : {}) }); },
    },
    isProjectTrusted: () => over.projectTrusted ?? false,
    reload: async () => { over.onReload(); },
    scopedModels: over.scopedModels ?? [],
    modelRegistry: over.modelRegistry ?? { getAvailable: () => [] },
  } as unknown as ExtensionCommandContext;
}

test('pi-hc-settings: TUI adapter toggles models in place, sets thinking ceiling and saves Pi policy', async (t) => {
  const dirs = setupDirs(t);
  const pi = fakePi();
  pi.settings['pi-hc'] = structuredClone(configuredSettings['pi-hc']);
  registerSubagentPolicyCommand(pi as never, {
    env: { PI_CODING_AGENT_DIR: dirs.agentDir },
    harnesses: TEST_HARNESSES,
    listModels: async () => CODEFREE_MODELS,
  });
  assert.equal(pi.commands.has(SUBAGENT_POLICY_COMMAND), true);
  const command = pi.commands.get(SUBAGENT_POLICY_COMMAND);
  assert.ok(command?.handler);

  const driver = createHostCustomDriver();
  const notices: Notice[] = [];
  let reloads = 0;
  const hostCtx = makeHostContext(driver, {
    cwd: dirs.cwd,
    notices,
    onReload: () => { reloads += 1; },
    scopedModels: [{ model: { provider: 'magpie', id: 'other' } }],
  });
  const running = (command!.handler as (args: string, ctx: ExtensionCommandContext) => Promise<void>)('', hostCtx);
  await driver.ready();
  // Main menu starts on harness; move down to model and open the model list.
  driver.send('down');
  driver.send('enter');
  assert.match(driver.render().join('\n'), /选择 Pi 允许的模型/);
  // Cursor starts on magpie/cheap (index 1 with the scoped model sorted first); move to magpie/other.
  assert.equal(driver.render().some((line) => line.startsWith('> [x] magpie/cheap')), true);
  driver.send('down');
  driver.send('enter');
  let lines = driver.render();
  assert.equal(lines.some((line) => line.startsWith('> [ ] magpie/other')), true);
  assert.equal(lines.some((line) => line.startsWith('  [x] magpie/cheap')), true);
  driver.send('enter');
  lines = driver.render();
  assert.equal(lines.some((line) => line.startsWith('> [x] magpie/other')), true);
  // Esc returns to main with cursor still on model; move down to thinking and open it.
  driver.send('esc');
  driver.send('down');
  driver.send('enter');
  assert.match(driver.render().join('\n'), /选择强度上限/);
  driver.send('up');
  driver.send('up');
  driver.send('enter');
  assert.match(driver.render().join('\n'), /^> thinking: <= low/m);
  // Main cursor is on thinking (index 2); move to save (index 4) and confirm.
  driver.send('down');
  driver.send('down');
  driver.send('enter');
  await running;

  assert.equal(reloads, 1);
  const saved = parseSubagentPolicySettings(JSON.parse(readFileSync(dirs.systemSettings, 'utf8')));
  assert.equal(saved.ok, true);
  if (saved.ok) {
    assert.deepEqual(saved.policy, {
      models: ['magpie/cheap', 'magpie/other'],
      thinkingLevels: ['off', 'minimal', 'low'],
      contextWindow: 100_000,
    });
  }
  assert.match(notices.at(-1)!.message, /已保存 harness "pi" 的 pi-hc\.subagent 策略/);
  assert.match(notices.at(-1)!.message, /系统级/);
});

test('pi-hc-settings: TUI adapter switches to codefree-o, uses discovered models and writes per-harness policy', async (t) => {
  const dirs = setupDirs(t);
  writeFileSync(dirs.systemSettings, JSON.stringify(configuredSettings, null, 2));
  const pi = fakePi();
  pi.settings['pi-hc'] = structuredClone(configuredSettings['pi-hc']);
  registerSubagentPolicyCommand(pi as never, {
    env: { PI_CODING_AGENT_DIR: dirs.agentDir },
    harnesses: TEST_HARNESSES,
    listModels: async () => CODEFREE_MODELS,
  });
  const command = pi.commands.get(SUBAGENT_POLICY_COMMAND)!;
  const driver = createHostCustomDriver();
  const notices: Notice[] = [];
  let reloads = 0;
  const running = (command.handler as (args: string, ctx: ExtensionCommandContext) => Promise<void>)('', makeHostContext(driver, {
    cwd: dirs.cwd,
    notices,
    onReload: () => { reloads += 1; },
  }));
  await driver.ready();
  // Main starts on harness; open harness picker and select codefree-o (index 1).
  driver.send('enter');
  assert.match(driver.render().join('\n'), /CodeFree-O \(codefree-o\)/);
  driver.send('down');
  driver.send('enter');
  let lines = driver.render().join('\n');
  assert.match(lines, /> harness: CodeFree-O \(codefree-o\)/);
  assert.doesNotMatch(lines, /thinking:/);
  assert.doesNotMatch(lines, /contextWindow:/);
  // Open model list: discovered codefree models are shown; toggle the first one on.
  driver.send('down');
  driver.send('enter');
  lines = driver.render().join('\n');
  assert.match(lines, /codefree\/DeepSeek-V4\.1-Flash-1214-TokenPlan/);
  assert.match(lines, /codefree\/GLM-5\.3-TokenPlan/);
  driver.send('enter');
  assert.match(driver.render().join('\n'), /> \[x\] codefree\/DeepSeek-V4\.1-Flash-1214-TokenPlan/);
  // Esc to main (cursor on model index 1), move down to save index 2, confirm.
  driver.send('esc');
  driver.send('down');
  driver.send('enter');
  await running;
  assert.equal(reloads, 1);
  const parsed = parseSubagentSettings(JSON.parse(readFileSync(dirs.systemSettings, 'utf8')));
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.deepEqual(parsed.settings.external['codefree-o'], { models: ['codefree/DeepSeek-V4.1-Flash-1214-TokenPlan'] });
    assert.deepEqual(parsed.settings.pi?.models, ['magpie/cheap', 'magpie/other']);
  }
  assert.match(notices.at(-1)!.message, /已保存 harness "codefree-o"/);
});

test('pi-hc-settings: context input, manual model entry and cancel keys via TUI adapter', async (t) => {
  const dirs = setupDirs(t);
  const pi = fakePi();
  pi.settings['pi-hc'] = structuredClone(configuredSettings['pi-hc']);
  registerSubagentPolicyCommand(pi as never, {
    env: { PI_CODING_AGENT_DIR: dirs.agentDir },
    harnesses: TEST_HARNESSES,
    listModels: async () => CODEFREE_MODELS,
  });
  const command = pi.commands.get(SUBAGENT_POLICY_COMMAND)!;
  const notices: Notice[] = [];
  let reloads = 0;
  const driver = createHostCustomDriver();
  const running = (command.handler as (args: string, ctx: ExtensionCommandContext) => Promise<void>)('', makeHostContext(driver, {
    cwd: dirs.cwd,
    notices,
    onReload: () => { reloads += 1; },
  }));
  await driver.ready();
  // main: 0 harness, 1 model, 2 thinking, 3 context, 4 save. Move to contextWindow.
  driver.send('down');
  driver.send('down');
  driver.send('down');
  driver.send('enter');
  for (let i = 0; i < 6; i += 1) driver.send('backspace');
  for (const char of 'none') driver.send(char);
  driver.send('enter');
  assert.match(driver.render().join('\n'), /^> contextWindow: 不限制/m);
  // Save (cursor remains on contextWindow index 3; move down to save index 4).
  driver.send('down');
  driver.send('enter');
  await running;
  assert.equal(reloads, 1);
  const saved = parseSubagentPolicySettings(JSON.parse(readFileSync(dirs.systemSettings, 'utf8')));
  assert.equal(saved.ok, true);
  if (saved.ok) {
    assert.equal(saved.policy.contextWindow, null);
    assert.deepEqual(saved.policy.models, ['magpie/cheap', 'magpie/other']);
  }

  const before = readFileSync(dirs.systemSettings, 'utf8');
  const cancelDriver = createHostCustomDriver();
  const cancelled = (command.handler as (args: string, ctx: ExtensionCommandContext) => Promise<void>)('', makeHostContext(cancelDriver, {
    cwd: dirs.cwd,
    notices: [],
    onReload: () => { reloads += 1; },
  }));
  await cancelDriver.ready();
  cancelDriver.send('esc');
  await cancelled;
  assert.equal(readFileSync(dirs.systemSettings, 'utf8'), before);
  assert.equal(reloads, 1);
});

test('pi-hc-settings: registration exposes host context and manual model entry row', async (t) => {
  const dirs = setupDirs(t);
  const pi = fakePi();
  pi.settings['pi-hc'] = structuredClone(configuredSettings['pi-hc']);
  registerSubagentPolicyCommand(pi as never, {
    env: { PI_CODING_AGENT_DIR: dirs.agentDir },
    harnesses: TEST_HARNESSES,
    listModels: async () => CODEFREE_MODELS,
  });
  const command = pi.commands.get(SUBAGENT_POLICY_COMMAND)!;

  const driver = createHostCustomDriver();
  const notices: Notice[] = [];
  let reloads = 0;
  const running = (command.handler as (args: string, ctx: ExtensionCommandContext) => Promise<void>)('', makeHostContext(driver, {
    cwd: dirs.cwd,
    notices,
    onReload: () => { reloads += 1; },
    scopedModels: [{ model: { provider: 'anthropic', id: 'from-scoped' } }],
    modelRegistry: { getAvailable: () => [{ provider: 'fallback', id: 'ignored' }] },
  }));
  await driver.ready();
  // Open model list from main row 1.
  driver.send('down');
  driver.send('enter');
  const listing = driver.render().join('\n');
  assert.match(listing, /anthropic\/from-scoped/);
  assert.doesNotMatch(listing, /fallback\/ignored/);
  // Cursor starts on magpie/cheap (options sorted: anthropic/from-scoped, magpie/cheap, magpie/other);
  // move twice to the trailing "+ 手动输入..." row.
  driver.send('down');
  driver.send('down');
  driver.send('enter');
  assert.match(driver.render().join('\n'), /输入允许的模型/);
  for (let i = 0; i < 'magpie/cheap, magpie/other'.length; i += 1) driver.send('backspace');
  for (const char of 'magpie/custom') driver.send(char);
  driver.send('enter');
  assert.match(driver.render().join('\n'), /> model: magpie\/custom/m);
  // Save (model row index 1 -> down x3 to save index 4).
  driver.send('down');
  driver.send('down');
  driver.send('down');
  driver.send('enter');
  await running;
  assert.equal(reloads, 1);
  const saved = parseSubagentPolicySettings(JSON.parse(readFileSync(dirs.systemSettings, 'utf8')));
  assert.equal(saved.ok, true);
  if (saved.ok) assert.deepEqual(saved.policy.models, ['magpie/custom']);
  assert.match(notices.at(-1)!.message, /已保存 harness "pi" 的 pi-hc\.subagent 策略/);
});

test('pi-hc-settings: default harness discovery loads harness plugins and passes discovered models to the wizard', async (t) => {
  const dirs = setupDirs(t);
  const pluginDir = join(dirs.root, 'plugins');
  mkdirSync(pluginDir, { recursive: true });
  const pluginPath = join(pluginDir, 'external.json');
  writeFileSync(pluginPath, JSON.stringify({
    id: 'external-plugin',
    harnesses: [
      { id: 'codefree-o', name: 'CodeFree-O', run: ['codefree-o'], model: { flag: '-m' }, ready: { type: 'osc-idle' } },
      { id: 'claude', name: 'Claude Code', run: ['claude'] },
    ],
  }));
  writeFileSync(join(dirs.root, 'other.json'), JSON.stringify({
    id: 'unused-plugin',
    harnesses: [{ id: 'should-not-be-a-harness', run: ['nope'] }],
  }));
  const deps: SubagentPolicyCommandDeps = {
    getSettings: () => ({}),
    env: { PI_CODING_AGENT_DIR: dirs.agentDir, PI_HC_HARNESS_PLUGINS: pluginPath },
    listModels: async (harness) => (harness.id === 'codefree-o' ? ['codefree/discovered'] : []),
  };

  const listed = createUi();
  await runSubagentPolicyCommand(deps, 'harnesses', makeContext(listed.ui, { cwd: dirs.cwd }));
  const text = listed.notices.at(-1)!.message;
  assert.match(text, /codefree-o — CodeFree-O \[二等公民\]/);
  assert.match(text, /claude — Claude Code \[二等公民, 无模型配置\]/);
  assert.doesNotMatch(text, /should-not-be-a-harness/);

  let seen: PolicyWizardState | undefined;
  await runSubagentPolicyCommand(deps, '', makeContext(createUi().ui, {
    cwd: dirs.cwd,
    availableModels: ['magpie/parent'],
    runWizard: async (state) => { seen = state; return { kind: 'cancel' }; },
  }));
  const codefree = seen?.harnesses.find((harness) => harness.id === 'codefree-o');
  assert.ok(codefree);
  assert.equal(codefree.supportsModel, true);
  assert.deepEqual(codefree.availableModels, ['codefree/discovered']);
  assert.equal(seen?.harnesses.find((harness) => harness.id === 'pi')?.availableModels[0], 'magpie/parent');
  assert.equal(seen?.harnesses.some((harness) => harness.id === 'should-not-be-a-harness'), false);

  // Saving a model for the plugin harness works without a harness override or custom listModels.
  const saveDeps: SubagentPolicyCommandDeps = {
    getSettings: () => ({}),
    env: { PI_CODING_AGENT_DIR: dirs.agentDir, PI_HC_HARNESS_PLUGINS: pluginPath },
  };
  const savedUi = createUi();
  await runSubagentPolicyCommand(saveDeps, 'model codefree/discovered --harness codefree-o', makeContext(savedUi.ui, { cwd: dirs.cwd }));
  const saved = parseSubagentSettings(JSON.parse(readFileSync(dirs.systemSettings, 'utf8')));
  assert.equal(saved.ok, true);
  if (saved.ok) assert.deepEqual(saved.settings.external['codefree-o'], { models: ['codefree/discovered'] });
});
test('pi-hc-settings: available model ids mirror /model scoping behaviour and status output', () => {
  assert.deepEqual(availableModelIdsFromContext({
    scopedModels: [{ model: { provider: 'magpie', id: 'a' } }, { model: { id: 'bare' } }],
    modelRegistry: { getAvailable: () => [{ provider: 'x', id: 'y' }] },
  }), ['bare', 'magpie/a']);
  assert.deepEqual(availableModelIdsFromContext({
    scopedModels: [],
    modelRegistry: { getAvailable: () => [{ provider: 'magpie', id: 'fallback' }] },
  }), ['magpie/fallback']);
  assert.deepEqual(availableModelIdsFromContext(null), []);

  const status = formatPolicyStatus(configuredSettings, {
    cwd: '/repo',
    projectTrusted: true,
    env: { PI_CODING_AGENT_DIR: '/agent' },
  });
  assert.match(status, /pi-hc\.subagent 策略（按 harness）/);
  assert.match(status, /model: magpie\/cheap, magpie\/other/);
  assert.match(status, /thinking: <= high/);
  assert.match(status, /contextWindow: 100000/);
  assert.ok(status.includes(`系统设置: ${join('/agent', 'settings.json')}`), status);
  assert.ok(status.includes(`项目覆盖: ${join('/repo', '.pi', 'settings.json')}`), status);
  const externalStatus = formatPolicyStatus({
    'pi-hc': { subagent: { harnesses: { pi: configuredSettings['pi-hc'].subagent.harnesses.pi, 'codefree-o': { model: 'codefree/a' } } } },
  }, {
    cwd: '/repo',
    projectTrusted: false,
    systemSettingsPath: '/agent/settings.json',
    harnessId: 'codefree-o',
  });
  assert.match(externalStatus, /harnesses\.codefree-o 策略（有效）/);
  assert.match(externalStatus, /model: codefree\/a/);
  assert.doesNotMatch(externalStatus, /thinking:/);
  assert.match(formatPolicyStatus({ 'pi-hc': { subagent: 'bad' } }, {
    cwd: '/repo',
    projectTrusted: false,
    systemSettingsPath: '/agent/settings.json',
  }), /策略无效.*pi-hc\.subagent must be an object/);
  assert.match(formatPolicyStatus({
    'pi-hc': { subagent: { models: ['legacy/a'], thinkingLevels: ['high'] } },
  }, {
    cwd: '/repo',
    projectTrusted: false,
    systemSettingsPath: '/agent/settings.json',
  }), /legacy flat pi-hc\.subagent settings are no longer supported/);
});

// Keep the wizard outcome type exercised by TypeScript in this file.
const _outcomeCheck: PolicyWizardOutcome = { kind: 'cancel' };
void _outcomeCheck;
