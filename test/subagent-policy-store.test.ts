/** Persistence helpers for per-harness `pi-hc.subagent.harnesses`: settings mutation, roundtrip and target selection. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseSubagentPolicySettings, parseSubagentSettings, type SubagentPolicy } from '../src/subagent-policy.ts';
import {
  draftPolicyFromSettings,
  policySettingsSection,
  projectSettingsPath,
  readSettingsObject,
  resolvePolicyWriteTarget,
  settingsFileHasSubagentPolicy,
  withSubagentPolicyInSettings,
  writePolicySettingsFile,
} from '../src/subagent-policy-store.ts';
import { withCleanup } from './test-utils.ts';

const policy: SubagentPolicy = {
  models: ['magpie/cheap', 'magpie/other'],
  thinkingLevels: ['low', 'medium', 'high'],
  contextWindow: 120_000,
};

test('subagent policy store: writes per-harness pi-hc.subagent policy while preserving unrelated settings keys', () => {
  const original = {
    defaultProvider: 'magpie',
    packages: ['npm:pi-btw'],
    'pi-hc': { maxDepth: 1, maxThinking: 'medium' },
  };
  const next = withSubagentPolicyInSettings(original, 'pi', policy);
  assert.deepEqual(next, {
    defaultProvider: 'magpie',
    packages: ['npm:pi-btw'],
    'pi-hc': {
      maxDepth: 1,
      maxThinking: 'medium',
      subagent: {
        harnesses: {
          pi: {
            models: ['magpie/cheap', 'magpie/other'],
            thinkingLevels: ['low', 'medium', 'high'],
            contextWindow: 120_000,
          },
        },
      },
    },
  });
  assert.equal('subagent' in (original['pi-hc'] as Record<string, unknown>), false, 'input settings are not mutated');

  const uncapped = withSubagentPolicyInSettings({
    'pi-hc': { subagent: { model: 'legacy/one', thinkingLevels: ['low'], contextWindow: 9000 } },
  }, 'pi', { models: ['magpie/cheap'], thinkingLevels: ['low'], contextWindow: null });
  assert.deepEqual(uncapped, {
    'pi-hc': {
      subagent: { harnesses: { pi: { model: 'magpie/cheap', thinkingLevels: ['low'], contextWindow: null } } },
    },
  });
  assert.deepEqual(policySettingsSection('pi', { models: ['a/b', 'c/d'], thinkingLevels: ['off', 'low'], contextWindow: null }), {
    models: ['a/b', 'c/d'],
    thinkingLevels: ['off', 'low'],
    contextWindow: null,
  });
  assert.deepEqual(policySettingsSection('pi', { models: ['a/b'], thinkingLevels: ['off', 'low'], contextWindow: 1024 }), {
    model: 'a/b',
    thinkingLevels: ['off', 'low'],
    contextWindow: 1024,
  });
  assert.deepEqual(policySettingsSection('codefree-o', { models: ['codefree/a', 'codefree/b'] }), {
    models: ['codefree/a', 'codefree/b'],
  });
  assert.deepEqual(policySettingsSection('codefree-o', { models: ['codefree/a'] }), { model: 'codefree/a' });
  assert.deepEqual(policySettingsSection('codex', { models: [] }), {});

  // Writing an external harness keeps the Pi policy and other harness entries.
  const both = withSubagentPolicyInSettings(next, 'codefree-o', { models: ['codefree/a'] });
  assert.deepEqual((both['pi-hc'] as Record<string, unknown>).subagent, {
    harnesses: {
      pi: {
        models: ['magpie/cheap', 'magpie/other'],
        thinkingLevels: ['low', 'medium', 'high'],
        contextWindow: 120_000,
      },
      'codefree-o': { model: 'codefree/a' },
    },
  });
  const externalRemoved = withSubagentPolicyInSettings(both, 'codefree-o', null);
  assert.deepEqual(externalRemoved, next);

  const removed = withSubagentPolicyInSettings(next, 'pi', null);
  assert.deepEqual(removed, {
    defaultProvider: 'magpie',
    packages: ['npm:pi-btw'],
    'pi-hc': { maxDepth: 1, maxThinking: 'medium' },
  });
  const emptied = withSubagentPolicyInSettings(
    { 'pi-hc': { subagent: { harnesses: { pi: policySettingsSection('pi', policy) } } } },
    null,
    null,
  );
  assert.deepEqual(emptied, {});
  const clearedHarness = withSubagentPolicyInSettings(
    { 'pi-hc': { subagent: { harnesses: { pi: policySettingsSection('pi', policy), codex: {} } } } },
    'pi',
    null,
  );
  assert.deepEqual(clearedHarness, { 'pi-hc': { subagent: { harnesses: { codex: {} } } } });

  assert.throws(() => withSubagentPolicyInSettings([], 'pi', null), /must be a JSON object/);
  assert.throws(() => withSubagentPolicyInSettings({ 'pi-hc': 'bad' }, 'pi', policy), /pi-hc settings must be an object/);
  assert.throws(() => withSubagentPolicyInSettings({ 'pi-hc': { subagent: 'bad' } }, 'pi', policy), /pi-hc\.subagent settings must be an object/);
  assert.throws(() => withSubagentPolicyInSettings({ 'pi-hc': { subagent: { harnesses: [] } } }, 'pi', policy), /harnesses must be an object/);
});

test('subagent policy store: file roundtrip keeps existing settings and removes only the targeted harness', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-hc-policy-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'settings.json');
  writeFileSync(file, JSON.stringify({ defaultModel: 'auto/deepseek-v4.1-flash', 'pi-hc': { maxActiveSubagents: 4 } }, null, 2));

  writePolicySettingsFile(file, 'pi', policy);
  writePolicySettingsFile(file, 'codefree-o', { models: ['codefree/a', 'codefree/b'] });
  const stored = readSettingsObject(file)!;
  assert.equal(stored.defaultModel, 'auto/deepseek-v4.1-flash');
  assert.deepEqual((stored['pi-hc'] as Record<string, unknown>).maxActiveSubagents, 4);
  const parsedPi = parseSubagentPolicySettings(stored);
  assert.equal(parsedPi.ok, true);
  if (parsedPi.ok) assert.deepEqual(parsedPi.policy, policy);
  const parsed = parseSubagentSettings(stored);
  assert.equal(parsed.ok, true);
  if (parsed.ok) assert.deepEqual(parsed.settings.external['codefree-o'], { models: ['codefree/a', 'codefree/b'] });

  writePolicySettingsFile(file, 'codefree-o', null);
  const afterExternalRemove = parseSubagentSettings(readSettingsObject(file)!);
  assert.equal(afterExternalRemove.ok, true);
  if (afterExternalRemove.ok) {
    assert.deepEqual(afterExternalRemove.settings.pi, policy);
    assert.deepEqual(afterExternalRemove.settings.external, {});
  }

  writePolicySettingsFile(file, 'pi', null);
  const afterRemove = readSettingsObject(file)!;
  assert.equal(afterRemove.defaultModel, 'auto/deepseek-v4.1-flash');
  assert.deepEqual(afterRemove['pi-hc'], { maxActiveSubagents: 4 });

  writePolicySettingsFile(file, null, null);
  assert.deepEqual(readSettingsObject(file), {
    defaultModel: 'auto/deepseek-v4.1-flash',
    'pi-hc': { maxActiveSubagents: 4 },
  });

  assert.deepEqual(readdirSync(dir), ['settings.json'], 'atomic write leaves no temp file behind');

  writePolicySettingsFile(join(dir, 'nested', 'settings.json'), 'pi', policy);
  assert.equal(existsSync(join(dir, 'nested', 'settings.json')), true);
  assert.equal(readFileSync(file, 'utf8').endsWith('\n'), true, 'settings file ends with a newline');
});

test('subagent policy store: invalid settings files fail with path context', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-hc-policy-store-bad-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const broken = join(dir, 'settings.json');
  writeFileSync(broken, '{not json');
  assert.throws(() => readSettingsObject(broken), /cannot parse .*settings\.json/);
  const arrayFile = join(dir, 'array.json');
  writeFileSync(arrayFile, '[]');
  assert.throws(() => readSettingsObject(arrayFile), /must contain a JSON object/);
});

test('subagent policy store: write target prefers a trusted project override, otherwise system', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-hc-policy-target-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const system = join(dir, 'agent', 'settings.json');
  const cwd = join(dir, 'repo');
  mkdirSync(join(cwd, '.pi'), { recursive: true });
  const project = join(cwd, '.pi', 'settings.json');
  assert.equal(projectSettingsPath(cwd), project);

  assert.deepEqual(
    resolvePolicyWriteTarget({ cwd, projectTrusted: true, systemSettingsPath: system }),
    { scope: 'system', path: system },
  );
  writeFileSync(project, JSON.stringify({ 'pi-hc': { maxDepth: 2 } }));
  assert.equal(settingsFileHasSubagentPolicy(project), false);
  assert.equal(
    resolvePolicyWriteTarget({ cwd, projectTrusted: true, systemSettingsPath: system }).scope,
    'system',
  );
  writeFileSync(project, JSON.stringify({ 'pi-hc': { subagent: { harnesses: { pi: { models: ['a/b'], thinkingLevels: ['low'] } } } } }));
  assert.equal(settingsFileHasSubagentPolicy(project), true);
  assert.deepEqual(
    resolvePolicyWriteTarget({ cwd, projectTrusted: true, systemSettingsPath: system }),
    { scope: 'project', path: project },
  );
  assert.deepEqual(
    resolvePolicyWriteTarget({ cwd, projectTrusted: false, systemSettingsPath: system }),
    { scope: 'system', path: system },
  );
});

test('subagent policy store: draft salvage keeps valid fields from partially invalid settings', withCleanup(() => {
  assert.deepEqual(draftPolicyFromSettings(undefined, 'pi'), {
    models: [],
    thinkingLevels: ['low', 'medium', 'high'],
    contextWindow: null,
  });
  assert.deepEqual(draftPolicyFromSettings({
    'pi-hc': {
      subagent: {
        harnesses: {
          pi: {
            model: 'magpie/old',
            thinkingLevels: ['high', 'turbo', 'high'],
            contextWindow: -5,
          },
        },
      },
    },
  }, 'pi'), {
    models: ['magpie/old'],
    thinkingLevels: ['high'],
    contextWindow: null,
  });
  assert.deepEqual(draftPolicyFromSettings({
    'pi-hc': {
      subagent: {
        harnesses: {
          pi: {
            models: [' a/b ', '', 'c/d', 'a/b'],
            thinkingLevels: 'not-array',
            contextWindow: 64_000,
          },
        },
      },
    },
  }, 'pi'), {
    models: ['a/b', 'c/d'],
    thinkingLevels: ['low', 'medium', 'high'],
    contextWindow: 64_000,
  });
  assert.deepEqual(draftPolicyFromSettings(undefined, 'codefree-o'), { models: [] });
  assert.deepEqual(draftPolicyFromSettings({
    'pi-hc': {
      subagent: {
        harnesses: {
          'codefree-o': { models: [' codefree/a ', '', 'codefree/a', 'codefree/b'] },
        },
      },
    },
  }, 'codefree-o'), {
    models: ['codefree/a', 'codefree/b'],
  });
  // Legacy flat settings no longer feed the new per-harness draft.
  assert.deepEqual(draftPolicyFromSettings({
    'pi-hc': { subagent: { models: ['magpie/legacy'], thinkingLevels: ['high'] } },
  }, 'pi'), {
    models: [],
    thinkingLevels: ['low', 'medium', 'high'],
    contextWindow: null,
  });
}));
