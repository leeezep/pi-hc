/** Harness primitives and plugin registry: pi default, plugin definitions, launch argv, model discovery, prompt injection and launch preparation. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildExternalHarnessPrompt,
  discoverHarnessModels,
  externalLaunchArgv,
  parseModelListOutput,
  PI_HARNESS_ID,
  type HarnessPluginDefinition,
} from '../src/harness.ts';
import {
  HARNESS_PLUGINS_ENV,
  HARNESS_PLUGINS_SETTING,
  listHarnesses,
  prepareHarnessLaunch,
  resolveHarness,
} from '../src/harness-plugins.ts';

function tempDir(t: { after(fn: () => void): void }, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeJsonPlugin(dir: string, name: string, plugin: unknown): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, JSON.stringify(plugin), 'utf8');
  return path;
}

function writeCjsPlugin(dir: string, name: string, source: string): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, source, 'utf8');
  return path;
}

function settingsWithPlugins(specs: unknown[]): unknown {
  return { 'pi-hc': { [HARNESS_PLUGINS_SETTING]: specs } };
}

const demoPlugin: HarnessPluginDefinition = {
  id: 'demo-plugin',
  name: 'Demo Plugin',
  harnesses: [
    {
      id: 'external-o',
      name: 'External O',
      run: ['external-o', '--no-open'],
      model: { flag: '-m', listArgs: ['models-json'] },
      ready: { type: 'osc-idle', app: 'external-o' },
    },
    {
      id: 'plain',
      run: ['plain-agent', '--flag'],
    },
  ],
};

test('harness: pi is the only built-in harness and no plugin is required', () => {
  const listed = listHarnesses();
  assert.equal(listed.ok, true);
  if (!listed.ok) return;
  assert.deepEqual(listed.harnesses.map((harness) => harness.id), [PI_HARNESS_ID]);
  assert.equal(listed.harnesses[0]!.kind, 'pi');
  assert.equal(listed.harnesses[0]!.firstClass, true);
  assert.equal(listed.harnesses[0]!.supportsModel, true);
  assert.equal(listed.harnesses[0]!.modelSource, 'pi');
  assert.equal(listed.harnesses[0]!.source, 'pi');
  assert.deepEqual(listed.harnesses[0]!.ready, { type: 'terminal-live' });
});

test('harness: plugins are loaded from pi-hc.harnessPlugins inline JSON and JSON files', (t) => {
  const dir = tempDir(t, 'pi-hc-harness-');
  const jsonPath = writeJsonPlugin(dir, 'plugin.json', {
    id: 'json-plugin',
    harnesses: [
      { id: 'j1', run: ['j-one'], model: { flag: '--model' }, ready: { type: 'osc-idle' } },
      { id: 'j2', run: ['j-two'] },
    ],
  });
  const listed = listHarnesses({ settings: settingsWithPlugins([jsonPath, demoPlugin]) });
  assert.equal(listed.ok, true);
  if (!listed.ok) return;
  assert.deepEqual(listed.harnesses.map((harness) => harness.id), ['pi', 'j1', 'j2', 'external-o', 'plain']);
  assert.equal(listed.harnesses[0]!.kind, 'pi');

  const j1 = listed.harnesses.find((harness) => harness.id === 'j1')!;
  assert.equal(j1.kind, 'external');
  assert.equal(j1.firstClass, false);
  assert.equal(j1.source, 'plugin');
  assert.equal(j1.pluginId, 'json-plugin');
  assert.equal(j1.supportsModel, true);
  assert.equal(j1.modelSource, 'plugin');
  assert.deepEqual(j1.ready, { type: 'osc-idle' });

  const j2 = listed.harnesses.find((harness) => harness.id === 'j2')!;
  assert.equal(j2.name, 'j2');
  assert.equal(j2.supportsModel, false);
  assert.equal(j2.modelSource, 'none');
  assert.deepEqual(j2.ready, { type: 'terminal-live' });
});

test('harness: PI_HC_HARNESS_PLUGINS loads CJS modules exporting functions and receives launch context', async (t) => {
  const dir = tempDir(t, 'pi-hc-harness-');
  const path = writeCjsPlugin(dir, 'plugin.cjs', `
    module.exports = {
      id: 'cjs-plugin',
      harnesses: [{
        id: 'cjs-ext',
        name: 'CJS Ext',
        run: ['cjs-ext', '--serve'],
        ready: { type: 'osc-idle', app: 'cjs-app' },
        prepareLaunch(ctx) {
          return {
            env: { DEMO_MODEL: ctx.model ?? '', DEMO_AGENT_DIR: ctx.agentDir, DEMO_PLUGIN_DIR: ctx.pluginDir },
            args: ['--prepared', ctx.model ?? 'none'],
            notes: ['prepared:' + (ctx.model ?? 'none')],
          };
        },
        model: {
          flag: '-m',
          listArgs: ['--list-models'],
          parse(stdout) { return stdout.split(',').map((part) => part.trim()).filter(Boolean); },
        },
      }],
    };
  `);
  const env = { [HARNESS_PLUGINS_ENV]: path, PI_CODING_AGENT_DIR: join(dir, 'agent') };
  const resolved = resolveHarness('cjs-ext', { env });
  assert.equal(resolved.ok, true);
  if (!resolved.ok) return;
  const harness = resolved.harness;
  assert.equal(harness.pluginId, 'cjs-plugin');
  assert.equal(harness.pluginDir, dir);
  assert.equal(harness.model?.flag, '-m');

  const prepared = await prepareHarnessLaunch(harness, { env, model: 'vendor/a' });
  assert.deepEqual(prepared, {
    ok: true,
    env: {
      DEMO_MODEL: 'vendor/a',
      DEMO_AGENT_DIR: join(dir, 'agent'),
      DEMO_PLUGIN_DIR: dir,
    },
    args: ['--prepared', 'vendor/a'],
    notes: ['prepared:vendor/a'],
  });

  const empty = await prepareHarnessLaunch(harness, { env });
  assert.equal(empty.ok, true);
  if (empty.ok) assert.deepEqual(empty.env.DEMO_MODEL, '');
});

test('harness: plugin validation rejects bad specs, reserved ids and duplicates', (t) => {
  const dir = tempDir(t, 'pi-hc-harness-');
  const cases: Array<[unknown, RegExp]> = [
    [{ 'pi-hc': { harnessPlugins: 'not-array' } }, /pi-hc\.harnessPlugins must be an array/],
    [settingsWithPlugins([{ id: 'x', harnesses: [] }]), /harnesses must be a non-empty array/],
    [settingsWithPlugins([{ id: 'x', harnesses: [{ id: 'pi', run: ['x'] }] }]), /must not be the reserved built-in "pi"/],
    [settingsWithPlugins([{ id: 'x', harnesses: [{ id: 'bad id', run: ['x'] }] }]), /must match \[A-Za-z0-9\]/],
    [settingsWithPlugins([{ id: 'x', harnesses: [{ id: 'a', run: [] }] }]), /run must be a non-empty array/],
    [settingsWithPlugins([{ id: 'x', harnesses: [{ id: 'a', run: ['x'], model: { flag: '' } }] }]), /model\.flag must be a non-empty string/],
    [settingsWithPlugins([{ id: 'x', harnesses: [{ id: 'a', run: ['x'], ready: { type: 'weird' } }] }]), /ready\.type must be/],
    [settingsWithPlugins([{ id: 'x', harnesses: [{ id: 'a', run: ['x'], ready: { type: 'terminal-live', app: 'a' } }] }]), /ready\.app is only valid/],
    [settingsWithPlugins([{ id: 'x', harnesses: [{ id: 'a', run: ['x'], prepareLaunch: 'nope' }] }]), /prepareLaunch must be a function/],
    [settingsWithPlugins([{ id: 'x', harnesses: [{ id: 'a', run: ['x'] }] }, { id: 'y', harnesses: [{ id: 'a', run: ['y'] }] }]), /duplicate harness id "a"/],
    [settingsWithPlugins([join(dir, 'missing.json')]), /plugin file not found/],
  ];
  for (const [settings, pattern] of cases) {
    const listed = listHarnesses({ settings });
    assert.equal(listed.ok, false, JSON.stringify(settings));
    if (!listed.ok) assert.match(listed.error, pattern);
  }
  assert.equal(resolveHarness('pi', { settings: { 'pi-hc': { harnessPlugins: 'bad' } } }).ok, true, 'Pi resolves even when plugin settings are malformed');
});

test('harness: resolveHarness validates ids and lists available plugin harnesses', () => {
  const settings = settingsWithPlugins([demoPlugin]);
  const pi = resolveHarness('pi', { settings });
  assert.equal(pi.ok, true);
  if (pi.ok) assert.equal(pi.harness.kind, 'pi');
  const ext = resolveHarness(' external-o ', { settings });
  assert.equal(ext.ok, true);
  if (ext.ok) {
    assert.equal(ext.harness.id, 'external-o');
    assert.deepEqual(ext.harness.ready, { type: 'osc-idle', app: 'external-o' });
  }
  const empty = resolveHarness('   ', { settings });
  assert.equal(empty.ok, false);
  if (!empty.ok) assert.match(empty.error, /non-empty/);
  const unknown = resolveHarness('nope', { settings });
  assert.equal(unknown.ok, false);
  if (!unknown.ok) {
    assert.match(unknown.error, /unknown harness "nope"/);
    assert.match(unknown.error, /external-o/);
    assert.match(unknown.error, /harnessPlugins|https?:\/\//);
    assert.match(unknown.error, /PI_HC_HARNESS_PLUGINS/);
  }
});

test('harness: externalLaunchArgv appends plugin model flag and rejects unsupported models/Pi', () => {
  const listed = listHarnesses({ settings: settingsWithPlugins([demoPlugin]) });
  assert.equal(listed.ok, true);
  if (!listed.ok) return;
  const externalO = listed.harnesses.find((harness) => harness.id === 'external-o')!;
  const plain = listed.harnesses.find((harness) => harness.id === 'plain')!;
  const pi = listed.harnesses.find((harness) => harness.id === 'pi')!;

  assert.deepEqual(externalLaunchArgv(externalO, null), ['external-o', '--no-open']);
  assert.deepEqual(externalLaunchArgv(externalO, 'vendor/a'), ['external-o', '--no-open', '-m', 'vendor/a']);
  assert.deepEqual(externalLaunchArgv(plain, null), ['plain-agent', '--flag']);
  assert.throws(() => externalLaunchArgv(plain, 'x/y'), /does not support model selection/);
  assert.throws(() => externalLaunchArgv(pi, null), /Pi harness launch is handled by the Pi adapter/);
  assert.throws(() => externalLaunchArgv({ ...externalO, run: [] }, null), /has no run command/);
});

test('harness: external prompt explains direct hc usage and reports to the parent address', () => {
  const listed = listHarnesses({ settings: settingsWithPlugins([demoPlugin]) });
  assert.equal(listed.ok, true);
  if (!listed.ok) return;
  const harness = listed.harnesses.find((entry) => entry.id === 'external-o')!;
  const prompt = buildExternalHarnessPrompt(harness, 't-parent', 'Implement the feature.');
  assert.match(prompt, /external agent harness "External O" \(external-o\)/);
  assert.match(prompt, /launched by a Pi parent agent at t-parent/);
  assert.match(prompt, /pi-hc tools are not available/);
  assert.match(prompt, /`hc ls`/);
  assert.match(prompt, /`hc send <address> "<message>"`/);
  assert.match(prompt, /`hc read <address>`/);
  assert.match(prompt, /`hc wait <address>`/);
  assert.match(prompt, /hc send t-parent "<message>"/);
  assert.match(prompt, /Implement the feature\.$/);
});

test('harness: parseModelListOutput strips ANSI, skips chatter and dedupes', () => {
  assert.deepEqual(parseModelListOutput([
    '\x1b[1mvendor/a\x1b[0m',
    '',
    'Available models:',
    '  vendor/b  ',
    'vendor/a',
    'no-slash-model',
    'two words/model',
    'provider/model-1',
  ].join('\n')), ['vendor/a', 'vendor/b', 'provider/model-1']);
  assert.deepEqual(parseModelListOutput(''), []);
});

test('harness: discoverHarnessModels uses plugin model adapter and swallows failures', async () => {
  const listed = listHarnesses({ settings: settingsWithPlugins([demoPlugin]) });
  assert.equal(listed.ok, true);
  if (!listed.ok) return;
  const externalO = listed.harnesses.find((harness) => harness.id === 'external-o')!;
  const plain = listed.harnesses.find((harness) => harness.id === 'plain')!;
  const calls: Array<{ command: string; args: string[] }> = [];
  const models = await discoverHarnessModels(externalO, {
    runner: async (command, args) => {
      calls.push({ command, args });
      return 'vendor/a\nvendor/b\n';
    },
  });
  assert.deepEqual(calls, [{ command: 'external-o', args: ['--no-open', 'models-json'] }]);
  assert.deepEqual(models, ['vendor/a', 'vendor/b']);

  assert.deepEqual(await discoverHarnessModels(plain, {
    runner: async () => { throw new Error('must not run'); },
  }), [], 'non model-capable harnesses never execute a command');

  assert.deepEqual(await discoverHarnessModels(externalO, {
    runner: async () => { throw new Error('command failed'); },
  }), [], 'discovery failures degrade to an empty list');
});

test('harness: prepareHarnessLaunch validates plugin output and isolates failures', async () => {
  const makeHarness = (prepareLaunch: unknown) => ({
    id: 'p',
    name: 'P',
    kind: 'external' as const,
    firstClass: false,
    run: ['p'],
    supportsModel: false,
    modelSource: 'none' as const,
    source: 'plugin' as const,
    pluginId: 'test-plugin',
    ready: { type: 'terminal-live' as const },
    prepareLaunch: prepareLaunch as never,
  });
  const failed = await prepareHarnessLaunch(makeHarness(() => { throw new Error('boom'); }), { env: {} });
  assert.equal(failed.ok, false);
  if (!failed.ok) assert.match(failed.error, /test-plugin.*prepareLaunch failed.*boom/);

  const badEnv = await prepareHarnessLaunch(makeHarness(() => ({ env: { A: 1 } })), { env: {} });
  assert.equal(badEnv.ok, false);
  if (!badEnv.ok) assert.match(badEnv.error, /env must be an object of string values/);

  const badArgs = await prepareHarnessLaunch(makeHarness(() => ({ args: ['ok', 2] })), { env: {} });
  assert.equal(badArgs.ok, false);
  if (!badArgs.ok) assert.match(badArgs.error, /args must be an array of strings/);

  const badNotes = await prepareHarnessLaunch(makeHarness(() => ({ notes: 'no' })), { env: {} });
  assert.equal(badNotes.ok, false);
  if (!badNotes.ok) assert.match(badNotes.error, /notes must be an array of strings/);

  const badRecovery = await prepareHarnessLaunch(makeHarness(() => ({
    recovery: { sessionId: 'session-1', resumeArgv: ['worker', 42] },
  })), { env: {} });
  assert.equal(badRecovery.ok, false);
  if (!badRecovery.ok) assert.match(badRecovery.error, /resumeArgv/);
  const voidResult = await prepareHarnessLaunch(makeHarness(() => undefined), { env: {} });
  assert.deepEqual(voidResult, { ok: true, env: {}, args: [], notes: [] });
});

test('harness: scoped package specifiers and relative paths both resolve', (t) => {
  const dir = tempDir(t, 'pi-hc-harness-');
  const pkgDir = join(dir, 'node_modules', '@acme', 'harness-plugin');
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: '@acme/harness-plugin', version: '1.0.0', main: 'index.cjs' }), 'utf8');
  writeFileSync(join(pkgDir, 'index.cjs'), "module.exports = { id: 'acme', harnesses: [{ id: 'acme-ext', run: ['acme'] }] };", 'utf8');
  const localDir = join(dir, 'local');
  mkdirSync(localDir, { recursive: true });
  writeFileSync(join(localDir, 'plugin.cjs'), "module.exports = { id: 'local', harnesses: [{ id: 'local-ext', run: ['local'] }] };", 'utf8');

  const scoped = listHarnesses({ cwd: dir, settings: settingsWithPlugins(['@acme/harness-plugin']) });
  assert.equal(scoped.ok, true);
  if (scoped.ok) assert.equal(scoped.harnesses.some((harness) => harness.id === 'acme-ext'), true);

  const relative = listHarnesses({ cwd: dir, settings: settingsWithPlugins(['local/plugin.cjs']) });
  assert.equal(relative.ok, true);
  if (relative.ok) assert.equal(relative.harnesses.some((harness) => harness.id === 'local-ext'), true);
});

test('harness: ESM plugin modules with a default export load through createRequire', (t) => {
  const dir = tempDir(t, 'pi-hc-harness-');
  const path = join(dir, 'plugin.mjs');
  writeFileSync(path, "export default { id: 'esm', harnesses: [{ id: 'esm-ext', name: 'ESM Ext', run: ['esm'] }] };\n", 'utf8');
  const listed = listHarnesses({ settings: settingsWithPlugins([path]) });
  assert.equal(listed.ok, true);
  if (!listed.ok) return;
  assert.equal(listed.harnesses.find((harness) => harness.id === 'esm-ext')?.name, 'ESM Ext');
});
