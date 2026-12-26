/** Non-interactive `bin/pi-hc-settings.mjs` CLI: same parser/writer as `/pi-hc-settings`, agent-safe scope handling. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HarnessDefinition } from '../src/harness.ts';
import { runSettingsCli } from '../src/settings-cli.ts';
import { parseSubagentPolicySettings, parseSubagentSettings } from '../src/subagent-policy.ts';

const PI_HARNESS: HarnessDefinition = {
  id: 'pi', name: 'Pi', kind: 'pi', firstClass: true, run: [], supportsModel: true, modelSource: 'pi', source: 'pi',
  ready: { type: 'terminal-live' },
};
const CODEFREE_HARNESS: HarnessDefinition = {
  id: 'codefree-o', name: 'CodeFree-O', kind: 'external', firstClass: false, run: ['codefree-o'],
  supportsModel: true, modelSource: 'plugin', source: 'plugin', model: { flag: '-m' },
  ready: { type: 'osc-idle', app: 'codefree-o' },
};
const CLAUDE_HARNESS: HarnessDefinition = {
  id: 'claude', name: 'Claude Code', kind: 'external', firstClass: false, run: ['claude'],
  supportsModel: false, modelSource: 'none', source: 'plugin', model: null, ready: { type: 'terminal-live' },
};
const HARNESSES = [PI_HARNESS, CODEFREE_HARNESS, CLAUDE_HARNESS];

function setup(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), 'pi-hc-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agentDir = join(root, 'agent');
  const cwd = join(root, 'repo');
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  return {
    root,
    agentDir,
    cwd,
    systemSettings: join(agentDir, 'settings.json'),
    projectSettings: join(cwd, '.pi', 'settings.json'),
    env: { PI_CODING_AGENT_DIR: agentDir },
  };
}

function run(dirs: ReturnType<typeof setup>, args: string[]) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = runSettingsCli(args, {
    cwd: dirs.cwd,
    env: dirs.env,
    harnesses: HARNESSES,
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
  });
  return { code, stdout: stdout.join('\n'), stderr: stderr.join('\n') };
}

test('pi-hc-settings CLI: help, harnesses and unconfigured show exit cleanly', (t) => {
  const dirs = setup(t);
  const help = run(dirs, ['help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /禁止直接编辑 settings 文件/);
  assert.match(help.stdout, /--scope/);

  const harnesses = run(dirs, ['harnesses']);
  assert.equal(harnesses.code, 0);
  assert.match(harnesses.stdout, /pi — Pi \[一等公民/);
  assert.match(harnesses.stdout, /codefree-o — CodeFree-O/);
  assert.match(harnesses.stdout, /claude — Claude Code/);

  const show = run(dirs, ['show']);
  assert.equal(show.code, 0);
  assert.match(show.stdout, /not configured|未配置/);

  const interactive = run(dirs, []);
  assert.equal(interactive.code, 2);
  assert.match(interactive.stderr, /需要一个子命令/);

  const bad = run(dirs, ['wat']);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /unknown pi-hc-settings action "wat"/);

  const badScope = run(dirs, ['--scope', 'other', 'show']);
  assert.equal(badScope.code, 1);
  assert.match(badScope.stderr, /--scope must be auto, system or project/);
});

test('pi-hc-settings CLI: set writes system settings, preserves unrelated keys and validates Pi policy', (t) => {
  const dirs = setup(t);
  writeFileSync(dirs.systemSettings, JSON.stringify({
    defaultProvider: 'magpie',
    'pi-hc': { maxThinking: 'high' },
  }, null, 2));
  const set = run(dirs, ['set', 'harness=pi', 'model=magpie/cheap', 'thinking=medium', 'context=100000']);
  assert.equal(set.code, 0, set.stderr);
  assert.match(set.stdout, /已保存 harness "pi" 的 pi-hc\.subagent 策略/);
  assert.match(set.stdout, /位置: .*settings\.json（系统级）/);
  assert.match(set.stdout, /\/reload/);

  const saved = JSON.parse(readFileSync(dirs.systemSettings, 'utf8')) as Record<string, unknown>;
  assert.equal(saved.defaultProvider, 'magpie');
  assert.deepEqual((saved['pi-hc'] as Record<string, unknown>).maxThinking, 'high');
  const parsed = parseSubagentPolicySettings(saved);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.deepEqual(parsed.policy, {
      models: ['magpie/cheap'],
      thinkingLevels: ['off', 'minimal', 'low', 'medium'],
      contextWindow: 100_000,
    });
  }

  const model = run(dirs, ['model', 'magpie/other']);
  assert.equal(model.code, 0, model.stderr);
  const updated = parseSubagentPolicySettings(JSON.parse(readFileSync(dirs.systemSettings, 'utf8')));
  assert.equal(updated.ok, true);
  if (updated.ok) {
    assert.equal(updated.policy.models[0], 'magpie/other');
    assert.deepEqual(updated.policy.thinkingLevels, ['off', 'minimal', 'low', 'medium']);
    assert.equal(updated.policy.contextWindow, 100_000);
  }

  const incomplete = run(dirs, ['model', 'magpie/other']);
  assert.equal(incomplete.code, 0, 'model command keeps existing thinking levels');
  const invalid = run(setup(t), ['set', 'harness=pi', 'model=magpie/cheap']);
  assert.equal(invalid.code, 1);
  assert.match(invalid.stderr, /无法保存策略:.*thinkingLevels must be a non-empty array/);
});

test('pi-hc-settings CLI: project override auto-detection, --scope system and reset', (t) => {
  const dirs = setup(t);
  writeFileSync(dirs.systemSettings, JSON.stringify({
    'pi-hc': { subagent: { harnesses: { pi: { models: ['magpie/system'], thinkingLevels: ['off', 'low'], contextWindow: null } } } },
  }, null, 2));
  mkdirSync(join(dirs.cwd, '.pi'), { recursive: true });
  writeFileSync(dirs.projectSettings, JSON.stringify({
    'pi-hc': { subagent: { harnesses: { pi: { models: ['magpie/project'], thinkingLevels: ['off', 'low', 'medium'], contextWindow: null } } } },
  }, null, 2));

  const setProject = run(dirs, ['model', 'magpie/new']);
  assert.equal(setProject.code, 0, setProject.stderr);
  assert.match(setProject.stdout, /项目级覆盖/);
  const project = parseSubagentPolicySettings(JSON.parse(readFileSync(dirs.projectSettings, 'utf8')));
  assert.equal(project.ok, true);
  if (project.ok) assert.deepEqual(project.policy.models, ['magpie/new']);
  const system = parseSubagentPolicySettings(JSON.parse(readFileSync(dirs.systemSettings, 'utf8')));
  assert.equal(system.ok, true);
  if (system.ok) assert.deepEqual(system.policy.models, ['magpie/system'], 'project write leaves system untouched');

  const setSystem = run(dirs, ['--scope', 'system', 'model', 'magpie/system2']);
  assert.equal(setSystem.code, 0, setSystem.stderr);
  assert.match(setSystem.stdout, /注意: 当前项目 \.pi\/settings\.json/);
  const system2 = parseSubagentPolicySettings(JSON.parse(readFileSync(dirs.systemSettings, 'utf8')));
  assert.equal(system2.ok, true);
  if (system2.ok) assert.deepEqual(system2.policy.models, ['magpie/system2']);

  const resetProject = run(dirs, ['reset']);
  assert.equal(resetProject.code, 1);
  assert.match(resetProject.stderr, /\/pi-hc-settings/);
  assert.deepEqual(parseSubagentPolicySettings(JSON.parse(readFileSync(dirs.projectSettings, 'utf8'))), project);
  const after = parseSubagentPolicySettings(JSON.parse(readFileSync(dirs.systemSettings, 'utf8')));
  assert.equal(after.ok, true, 'system policy remains after resetting project override');
});

test('CLI rejects temporary escalation, reset and new project overrides across invocations', (t) => {
  const dirs = setup(t);
  assert.equal(run(dirs, ['set', 'model=p/m', 'thinking=high']).code, 0);
  const original = readFileSync(dirs.systemSettings, 'utf8');
  for (const args of [
    ['--scope', 'system', 'thinking', 'xhigh', '--harness', 'pi'],
    ['set', 'harness=pi', 'thinking=max'],
    ['reset'], ['reset', 'pi'],
    ['--scope', 'project', 'set', 'model=p/m', 'thinking=xhigh'],
  ]) {
    const result = run(dirs, args);
    assert.equal(result.code, 1, args.join(' '));
    assert.match(result.stderr, /cannot expand or reset.*\/pi-hc-settings/);
    assert.equal(readFileSync(dirs.systemSettings, 'utf8'), original);
  }
  assert.throws(() => readFileSync(dirs.projectSettings), { code: 'ENOENT' });
  assert.equal(run(dirs, ['thinking', 'medium']).code, 0);
  assert.equal(run(dirs, ['thinking', 'high']).code, 1);
});

test('CLI respects sparse Pi levels even when another harness is invalid', (t) => {
  const dirs = setup(t);
  writeFileSync(dirs.systemSettings, JSON.stringify({
    'pi-hc': { subagent: { harnesses: { pi: { model: 'p/m', thinkingLevels: ['high'] }, broken: 42 } } },
  }));
  assert.match(run(dirs, ['set', 'model=p/m', 'thinking=high']).stderr, /cannot expand/);
});

test('pi-hc-settings CLI: external harness model allowlist and unsupported option checks', (t) => {
  const dirs = setup(t);
  const set = run(dirs, ['--harness', 'codefree-o', 'models', 'codefree/a,codefree/b']);
  assert.equal(set.code, 0, set.stderr);
  const parsed = parseSubagentSettings(JSON.parse(readFileSync(dirs.systemSettings, 'utf8')));
  assert.equal(parsed.ok, true);
  if (parsed.ok) assert.deepEqual(parsed.settings.external['codefree-o'], { models: ['codefree/a', 'codefree/b'] });

  const thinking = run(dirs, ['--harness', 'codefree-o', 'thinking', 'high']);
  assert.equal(thinking.code, 1);
  assert.match(thinking.stderr, /仅支持 models/);

  const claude = run(dirs, ['--harness', 'claude', 'model', 'claude/x']);
  assert.equal(claude.code, 1);
  assert.match(claude.stderr, /不支持模型配置/);

  const reset = run(dirs, ['reset', 'codefree-o']);
  assert.equal(reset.code, 0, reset.stderr);
  const savedAfter = JSON.parse(readFileSync(dirs.systemSettings, 'utf8')) as Record<string, unknown>;
  assert.equal('pi-hc' in savedAfter, false, 'removing the only harness deletes the empty pi-hc section');
  const after = parseSubagentSettings(savedAfter);
  assert.equal(after.ok, false);
  if (!after.ok) assert.equal(after.kind, 'unconfigured');
});

test('pi-hc-settings CLI: discovers a harness plugin from settings and configures its models without losing plugin config', (t) => {
  const dirs = setup(t);
  const pluginPath = join(dirs.root, 'external-plugin.json');
  writeFileSync(pluginPath, JSON.stringify({
    id: 'external-plugin',
    harnesses: [
      { id: 'external-o', name: 'External O', run: ['external-o'], model: { flag: '-m' } },
    ],
  }));
  writeFileSync(dirs.systemSettings, JSON.stringify({
    'pi-hc': { harnessPlugins: [pluginPath] },
  }, null, 2));
  const exec = (args: string[]) => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = runSettingsCli(args, {
      cwd: dirs.cwd,
      env: dirs.env,
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
    });
    return { code, stdout: stdout.join('\n'), stderr: stderr.join('\n') };
  };

  const listed = exec(['harnesses']);
  assert.equal(listed.code, 0, listed.stderr);
  assert.match(listed.stdout, /external-o — External O \[二等公民\]/);

  const set = exec(['--harness', 'external-o', 'models', 'ext/a,ext/b']);
  assert.equal(set.code, 0, set.stderr);
  const saved = JSON.parse(readFileSync(dirs.systemSettings, 'utf8')) as Record<string, unknown>;
  const root = saved['pi-hc'] as Record<string, unknown>;
  assert.deepEqual(root.harnessPlugins, [pluginPath], 'plugin configuration survives policy writes');
  const parsed = parseSubagentSettings(saved);
  assert.equal(parsed.ok, true);
  if (parsed.ok) assert.deepEqual(parsed.settings.external['external-o'], { models: ['ext/a', 'ext/b'] });
});
