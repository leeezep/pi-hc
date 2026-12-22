/** `/pi-hc-settings`: argument parsing, persistence, interactive TUI adapter and host registration. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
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
} from '../src/subagent-policy-command.ts';
import { parseSubagentPolicySettings } from '../src/subagent-policy.ts';
import type { PolicyWizardOutcome, PolicyWizardState } from '../src/subagent-policy-ui.ts';
import { fakePi } from './test-utils.ts';

const configuredSettings = {
  'pi-hc': {
    subagent: {
      models: ['magpie/cheap', 'magpie/other'],
      thinkingLevels: ['off', 'minimal', 'low', 'medium', 'high'],
      contextWindow: 100_000,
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

test('pi-hc-settings: parses actions, strength ceilings and rejects malformed input', () => {
  assert.deepEqual(parsePolicyCommandArgs(''), { kind: 'interactive' });
  assert.deepEqual(parsePolicyCommandArgs('  show '), { kind: 'show' });
  assert.deepEqual(parsePolicyCommandArgs('help'), { kind: 'help' });
  assert.deepEqual(parsePolicyCommandArgs('reset'), { kind: 'reset' });
  assert.deepEqual(parsePolicyCommandArgs('model magpie/cheap'), { kind: 'set', patch: { models: ['magpie/cheap'] } });
  assert.deepEqual(parsePolicyCommandArgs('models magpie/cheap, magpie/other'), {
    kind: 'set',
    patch: { models: ['magpie/cheap', 'magpie/other'] },
  });
  assert.deepEqual(parsePolicyCommandArgs('thinking high'), {
    kind: 'set',
    patch: { thinkingLevels: ['off', 'minimal', 'low', 'medium', 'high'] },
  });
  assert.deepEqual(parsePolicyCommandArgs('thinking off'), {
    kind: 'set',
    patch: { thinkingLevels: ['off'] },
  });
  assert.deepEqual(parsePolicyCommandArgs('context 200000'), { kind: 'set', patch: { contextWindow: 200_000 } });
  assert.deepEqual(parsePolicyCommandArgs('context none'), { kind: 'set', patch: { contextWindow: null } });
  assert.deepEqual(parsePolicyCommandArgs('set model=magpie/cheap thinking=medium'), {
    kind: 'set',
    patch: { models: ['magpie/cheap'], thinkingLevels: ['off', 'minimal', 'low', 'medium'] },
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
    ['wat', /unknown pi-hc-settings action "wat"/],
  ] as Array<[string, RegExp]>) {
    const parsed = parsePolicyCommandArgs(input);
    assert.equal(parsed.kind, 'invalid', input);
    if (parsed.kind === 'invalid') assert.match(parsed.error, pattern);
  }

  assert.match(commandHelpText(), /^\/pi-hc-settings/);
  assert.match(commandHelpText(), /该等级及以下都允许/);
  assert.equal(SUBAGENT_POLICY_COMMAND, 'pi-hc-settings');
  const completions = completePolicyCommandArgs('mo');
  assert.deepEqual(completions?.map((item) => item.value), ['model', 'models']);
  assert.equal(completePolicyCommandArgs('model '), null);
  assert.ok((completePolicyCommandArgs('')?.length ?? 0) >= 8);
});

test('pi-hc-settings: non-interactive edits preserve other keys, write singular model, ceiling and reload', async (t) => {
  const dirs = setupDirs(t);
  writeFileSync(dirs.systemSettings, JSON.stringify({
    defaultProvider: 'magpie',
    'pi-hc': { maxThinking: 'high' },
  }, null, 2));
  const { ui, notices } = createUi();
  let reloads = 0;
  const ctx = makeContext(ui, { cwd: dirs.cwd, reload: async () => { reloads += 1; } });
  let effectiveSettings: unknown = { 'pi-hc': { maxThinking: 'high' } };
  const deps = { getSettings: () => effectiveSettings, env: { PI_CODING_AGENT_DIR: dirs.agentDir } };
  const refresh = (): void => { effectiveSettings = JSON.parse(readFileSync(dirs.systemSettings, 'utf8')); };

  await runSubagentPolicyCommand(deps, 'set model=magpie/cheap thinking=medium context=100000', ctx);
  assert.equal(reloads, 1);
  const saved = JSON.parse(readFileSync(dirs.systemSettings, 'utf8')) as Record<string, unknown>;
  assert.equal(saved.defaultProvider, 'magpie');
  assert.deepEqual((saved['pi-hc'] as Record<string, unknown>).maxThinking, 'high');
  const section = (saved['pi-hc'] as Record<string, unknown>).subagent as Record<string, unknown>;
  assert.equal(section.model, 'magpie/cheap', 'single model is stored under model');
  assert.equal('models' in section, false);
  assert.deepEqual(section.thinkingLevels, ['off', 'minimal', 'low', 'medium']);
  assert.equal(section.contextWindow, 100_000);
  assert.match(notices.at(-1)!.message, /已保存 pi-hc\.subagent 策略/);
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

test('pi-hc-settings: rejects incomplete or invalid edits without touching settings', async (t) => {
  const dirs = setupDirs(t);
  const { ui, notices } = createUi();
  let reloads = 0;
  const ctx = makeContext(ui, { cwd: dirs.cwd, reload: async () => { reloads += 1; } });
  const deps = { getSettings: () => ({}), env: { PI_CODING_AGENT_DIR: dirs.agentDir } };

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

test('pi-hc-settings: reset confirms, removes only the policy and reports reload failures', async (t) => {
  const dirs = setupDirs(t);
  writeFileSync(dirs.systemSettings, JSON.stringify({
    defaultModel: 'auto/deepseek-v4.1-flash',
    'pi-hc': { subagent: configuredSettings['pi-hc'].subagent, maxDepth: 2 },
  }, null, 2));
  let reloads = 0;
  const declined = createUi([false]);
  await runSubagentPolicyCommand(
    { getSettings: () => configuredSettings, env: { PI_CODING_AGENT_DIR: dirs.agentDir } },
    'reset',
    makeContext(declined.ui, { cwd: dirs.cwd, reload: async () => { reloads += 1; } }),
  );
  assert.equal(reloads, 0);
  assert.match(declined.notices.at(-1)!.message, /已取消/);
  assert.equal(existsSync(dirs.systemSettings), true);

  const accepted = createUi([true]);
  const ctx = makeContext(accepted.ui, {
    cwd: dirs.cwd,
    reload: async () => { reloads += 1; throw new Error('busy'); },
  });
  await runSubagentPolicyCommand(
    { getSettings: () => configuredSettings, env: { PI_CODING_AGENT_DIR: dirs.agentDir } },
    'reset',
    ctx,
  );
  assert.equal(reloads, 1);
  const saved = JSON.parse(readFileSync(dirs.systemSettings, 'utf8')) as Record<string, unknown>;
  assert.equal(saved.defaultModel, 'auto/deepseek-v4.1-flash');
  assert.deepEqual(saved['pi-hc'], { maxDepth: 2 });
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
        model: 'magpie/project-old',
        thinkingLevels: ['off', 'minimal', 'low', 'medium'],
        contextWindow: 50_000,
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
  const deps = { getSettings: () => projectPolicy, env: { PI_CODING_AGENT_DIR: dirs.agentDir } };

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

  // Untrusted projects are ignored: the write falls back to system settings.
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

test('pi-hc-settings: interactive flow uses runWizard outcomes (save/delete/cancel)', async (t) => {
  const dirs = setupDirs(t);
  const deps = { getSettings: () => configuredSettings, env: { PI_CODING_AGENT_DIR: dirs.agentDir } };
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
      return { kind: 'save', policy: { models: ['magpie/other'], thinkingLevels: ['off', 'minimal', 'low'], contextWindow: 64_000 } };
    },
    reload: async () => { reloads += 1; },
  }));
  assert.equal(seen?.screen, 'main');
  assert.deepEqual(seen?.availableModels, ['magpie/cheap', 'magpie/other']);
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

  writeFileSync(dirs.systemSettings, JSON.stringify(configuredSettings, null, 2));
  const deleted = createUi([true]);
  await runSubagentPolicyCommand(deps, '', makeContext(deleted.ui, {
    cwd: dirs.cwd,
    runWizard: async () => ({ kind: 'delete' }),
    reload: async () => { reloads += 1; },
  }));
  assert.equal(reloads, 2);
  assert.equal(JSON.parse(readFileSync(dirs.systemSettings, 'utf8'))['pi-hc'], undefined);

  // Declined delete confirm re-opens the wizard; the second outcome is cancel.
  writeFileSync(dirs.systemSettings, JSON.stringify(configuredSettings, null, 2));
  let wizardRuns = 0;
  const declinedDelete = createUi([false]);
  await runSubagentPolicyCommand(deps, '', makeContext(declinedDelete.ui, {
    cwd: dirs.cwd,
    runWizard: async () => {
      wizardRuns += 1;
      return wizardRuns === 1 ? { kind: 'delete' } : { kind: 'cancel' };
    },
    reload: async () => { reloads += 1; },
  }));
  assert.equal(wizardRuns, 2);
  assert.equal(reloads, 2, 'declined delete does not persist or reload');
  assert.equal(JSON.parse(readFileSync(dirs.systemSettings, 'utf8'))['pi-hc'].subagent !== undefined, true);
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

test('pi-hc-settings: TUI adapter toggles models in place, sets thinking ceiling and saves', async (t) => {
  const dirs = setupDirs(t);
  const pi = fakePi();
  pi.settings['pi-hc'] = { subagent: structuredClone(configuredSettings['pi-hc'].subagent) };
  registerSubagentPolicyCommand(pi as never, { env: { PI_CODING_AGENT_DIR: dirs.agentDir } });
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
  // Main menu cursor starts on model; Enter opens the model list.
  driver.send('enter');
  assert.match(driver.render().join('\n'), /选择允许的模型/);
  // Move to magpie/other and toggle it off: the row and cursor stay in place (no jump to top).
  driver.send('down');
  driver.send('enter');
  let lines = driver.render();
  assert.equal(lines.some((line) => line.startsWith('> [ ] magpie/other')), true);
  assert.equal(lines.some((line) => line.startsWith('  [x] magpie/cheap')), true);
  // Toggling it back on also keeps the same cursor row.
  driver.send('enter');
  lines = driver.render();
  assert.equal(lines.some((line) => line.startsWith('> [x] magpie/other')), true);
  assert.equal(lines.some((line) => line.startsWith('  [x] magpie/cheap')), true);
  // Esc returns to main with cursor still on model; move down to thinking and open it.
  driver.send('esc');
  driver.send('down');
  driver.send('enter');
  assert.match(driver.render().join('\n'), /选择强度上限/);
  // Current ceiling is high; move up twice to low and confirm (all levels <= low allowed).
  driver.send('up');
  driver.send('up');
  driver.send('enter');
  assert.match(driver.render().join('\n'), /^> thinking: <= low/m);
  // Move to save (index 3) and confirm.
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
  assert.match(notices.at(-1)!.message, /已保存 pi-hc\.subagent 策略/);
  assert.match(notices.at(-1)!.message, /系统级/);
});

test('pi-hc-settings: context input, manual model entry and delete/cancel keys via TUI adapter', async (t) => {
  const dirs = setupDirs(t);
  const pi = fakePi();
  pi.settings['pi-hc'] = { subagent: structuredClone(configuredSettings['pi-hc'].subagent) };
  registerSubagentPolicyCommand(pi as never, { env: { PI_CODING_AGENT_DIR: dirs.agentDir } });
  const command = pi.commands.get(SUBAGENT_POLICY_COMMAND)!;
  const notices: Notice[] = [];
  let reloads = 0;
  const driver = createHostCustomDriver();
  const running = (command.handler as (args: string, ctx: ExtensionCommandContext) => Promise<void>)('', makeHostContext(driver, {
    cwd: dirs.cwd,
    notices,
    onReload: () => { reloads += 1; },
  }));
  // Go to contextWindow, clear the value, type none and confirm.
  driver.send('down');
  driver.send('down');
  driver.send('enter');
  for (let i = 0; i < 6; i += 1) driver.send('backspace');
  for (const char of 'none') driver.send(char);
  driver.send('enter');
  assert.match(driver.render().join('\n'), /^> contextWindow: 不限制/m);
  // Save.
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

  // Cancel via Esc on main does not change files.
  const before = readFileSync(dirs.systemSettings, 'utf8');
  const cancelDriver = createHostCustomDriver();
  const cancelled = (command.handler as (args: string, ctx: ExtensionCommandContext) => Promise<void>)('', makeHostContext(cancelDriver, {
    cwd: dirs.cwd,
    notices: [],
    onReload: () => { reloads += 1; },
  }));
  cancelDriver.send('esc');
  await cancelled;
  assert.equal(readFileSync(dirs.systemSettings, 'utf8'), before);
  assert.equal(reloads, 1);
});

test('pi-hc-settings: registration exposes host context and manual model entry row', async (t) => {
  const dirs = setupDirs(t);
  const pi = fakePi();
  pi.settings['pi-hc'] = { subagent: structuredClone(configuredSettings['pi-hc'].subagent) };
  registerSubagentPolicyCommand(pi as never, { env: { PI_CODING_AGENT_DIR: dirs.agentDir } });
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
  // Enter model list; scoped model is listed (fallback registry omitted because scopedModels wins).
  driver.send('enter');
  const listing = driver.render().join('\n');
  assert.match(listing, /anthropic\/from-scoped/);
  assert.doesNotMatch(listing, /fallback\/ignored/);
  // Cursor starts on the first configured model (sorted after the scoped one); walk to the
  // trailing "+ 手动输入..." row, enter manual input, type a custom model and save.
  driver.send('down');
  driver.send('down');
  driver.send('enter');
  assert.match(driver.render().join('\n'), /输入允许的模型/);
  // Clear the pre-filled list and type a single model.
  for (let i = 0; i < 'magpie/cheap, magpie/other'.length; i += 1) driver.send('backspace');
  for (const char of 'magpie/custom') driver.send(char);
  driver.send('enter');
  assert.match(driver.render().join('\n'), /^> model: magpie\/custom/m);
  // Save.
  driver.send('down');
  driver.send('down');
  driver.send('down');
  driver.send('enter');
  await running;
  assert.equal(reloads, 1);
  const saved = parseSubagentPolicySettings(JSON.parse(readFileSync(dirs.systemSettings, 'utf8')));
  assert.equal(saved.ok, true);
  if (saved.ok) assert.deepEqual(saved.policy.models, ['magpie/custom']);
  assert.match(notices.at(-1)!.message, /已保存 pi-hc\.subagent 策略/);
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
  assert.match(status, /策略（有效）/);
  assert.match(status, /model: magpie\/cheap, magpie\/other/);
  assert.match(status, /thinking: <= high/);
  assert.match(status, /contextWindow: 100000/);
  assert.ok(status.includes(`系统设置: ${join('/agent', 'settings.json')}`), status);
  assert.ok(status.includes(`项目覆盖: ${join('/repo', '.pi', 'settings.json')}`), status);
  assert.match(formatPolicyStatus({ 'pi-hc': { subagent: 'bad' } }, {
    cwd: '/repo',
    projectTrusted: false,
    systemSettingsPath: '/agent/settings.json',
  }), /策略无效.*pi-hc\.subagent must be an object/);
});

// Keep the wizard outcome type exercised by TypeScript in this file.
const _outcomeCheck: PolicyWizardOutcome = { kind: 'cancel' };
void _outcomeCheck;
