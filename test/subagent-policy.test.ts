/** Effective Pi-settings per-harness subagent policy: parsing, evaluation and enforcement helpers. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import {
  assertExternalPolicyModel,
  assertPolicyModel,
  assertPolicyThinking,
  evaluateExternalPolicySettings,
  evaluateSubagentPolicySettings,
  formatThinkingAllowlist,
  isPositiveContextWindow,
  isThinkingAllowlistUpTo,
  parseContextWindowInput,
  parseModelIdList,
  parseSubagentPolicySettings,
  parseSubagentSettings,
  parseThinkingCeilingInput,
  resolveExternalSpawnPolicyModel,
  resolvePolicyContextWindow,
  resolveResumePolicyModel,
  resolveResumePolicyThinking,
  resolveSpawnPolicyModel,
  sanitizeModelIds,
  sanitizeThinkingLevels,
  subagentSettingsPath,
  type SubagentPolicy,
} from '../src/subagent-policy.ts';

const policy: SubagentPolicy = {
  models: ['magpie/cheap', 'magpie/other'],
  thinkingLevels: ['low', 'medium', 'high'],
  contextWindow: 100_000,
};

const piSettings = (section: Record<string, unknown>): Record<string, unknown> => ({
  'pi-hc': { subagent: { harnesses: { pi: section } } },
});

test('subagent policy: parsing distinguishes unconfigured from configured per-harness settings', () => {
  for (const settings of [undefined, null, {}, { 'pi-hc': {} }, { 'pi-hc': { subagent: null } }]) {
    assert.deepEqual(parseSubagentPolicySettings(settings), { ok: false, kind: 'unconfigured' });
  }
  assert.deepEqual(parseSubagentPolicySettings(piSettings({
    models: [' magpie/cheap ', 'magpie/cheap', 'magpie/other'],
    thinkingLevels: ['low', 'medium', 'high', 'low'],
    contextWindow: 200_000,
  })), {
    ok: true,
    policy: {
      models: ['magpie/cheap', 'magpie/other'],
      thinkingLevels: ['low', 'medium', 'high'],
      contextWindow: 200_000,
    },
  });
  assert.deepEqual(parseSubagentPolicySettings(piSettings({
    model: 'magpie/cheap', thinkingLevels: ['high'],
  })), {
    ok: true,
    policy: { models: ['magpie/cheap'], thinkingLevels: ['high'], contextWindow: null },
  });
  assert.deepEqual(parseSubagentPolicySettings(piSettings({
    models: 'magpie/cheap', thinkingLevels: ['low'],
  })), {
    ok: true,
    policy: { models: ['magpie/cheap'], thinkingLevels: ['low'], contextWindow: null },
  });

  const parsed = parseSubagentSettings({
    'pi-hc': {
      subagent: {
        harnesses: {
          pi: { models: ['magpie/cheap'], thinkingLevels: ['high'] },
          'codefree-o': { model: 'codefree/DeepSeek-V4.1-Flash-1214-TokenPlan' },
          codex: {},
        },
      },
    },
  });
  assert.deepEqual(parsed, {
    ok: true,
    settings: {
      pi: { models: ['magpie/cheap'], thinkingLevels: ['high'], contextWindow: null },
      external: {
        'codefree-o': { models: ['codefree/DeepSeek-V4.1-Flash-1214-TokenPlan'] },
        codex: { models: [] },
      },
    },
  });
});

test('subagent policy: breaking change rejects legacy flat settings and malformed harness sections', () => {
  const legacy = parseSubagentSettings({
    'pi-hc': { subagent: { models: ['magpie/cheap'], thinkingLevels: ['high'] } },
  });
  assert.equal(legacy.ok, false);
  if (!legacy.ok) {
    assert.equal(legacy.kind, 'invalid');
    assert.match(legacy.error, /legacy flat pi-hc\.subagent settings are no longer supported/);
  }
  assert.deepEqual(parseSubagentSettings({
    'pi-hc': { subagent: { models: ['magpie/cheap'], thinkingLevels: ['high'] } },
  }), legacy);

  const invalidCases: Array<[unknown, RegExp]> = [
    [[], /system settings must be a JSON object/],
    [{ 'pi-hc': 'bad' }, /pi-hc must be an object/],
    [{ 'pi-hc': { subagent: [] } }, /pi-hc\.subagent must be an object/],
    [{ 'pi-hc': { subagent: {} } }, /harnesses is required/],
    [{ 'pi-hc': { subagent: { harnesses: [] } } }, /harnesses must be an object/],
    [{ 'pi-hc': { subagent: { harnesses: { pi: [] } } } }, /harnesses\.pi must be an object/],
    [piSettings({ thinkingLevels: ['high'] }), /harnesses\.pi\.models is required/],
    [piSettings({ models: [], thinkingLevels: ['high'] }), /non-empty array/],
    [piSettings({ models: ['', ' '], thinkingLevels: ['high'] }), /non-empty model id/],
    [piSettings({ model: 'a', models: ['b'], thinkingLevels: ['high'] }), /either .*models or .*model/],
    [piSettings({ model: 'a', thinkingLevels: [] }), /thinkingLevels is required|thinkingLevels must be a non-empty array/],
    [piSettings({ model: 'a', thinkingLevels: ['turbo'] }), /invalid level "turbo"/],
    [piSettings({ model: 'a', thinkingLevels: ['high'], contextWindow: 0 }), /contextWindow must be a positive integer/],
    [piSettings({ model: 'a', thinkingLevels: ['high'], contextWindow: '200000' }), /contextWindow must be a positive integer/],
    [{ 'pi-hc': { subagent: { harnesses: { 'codefree-o': { models: [] } } } } }, /non-empty array/],
    [{ 'pi-hc': { subagent: { harnesses: { 'codefree-o': { model: 'a/b', models: ['c/d'] } } } } }, /either .*models or .*model/],
    [{ 'pi-hc': { subagent: { harnesses: { 'codefree-o': { model: ['a/b'] } } } } }, /model must be a non-empty string/],
    [{ 'pi-hc': { subagent: { harnesses: { 'codefree-o': { models: ['a/b'], thinkingLevels: ['high'] } } } } }, /only supported for the "pi" harness/],
    [{ 'pi-hc': { subagent: { harnesses: { 'codefree-o': { models: ['a/b'], contextWindow: 1000 } } } } }, /only supported for the "pi" harness/],
  ];
  for (const [settings, expected] of invalidCases) {
    const result = parseSubagentSettings(settings);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.kind, 'invalid');
      assert.match(result.error, expected);
    }
  }
});

test('subagent policy: evaluators report per-harness hints and keep project-overrides-system path wording', () => {
  const missingPath = join('fixture-root', 'agent', 'settings.json');
  for (const settings of [undefined, null, {}, { 'pi-hc': {} }, { 'pi-hc': { subagent: null } }, { 'pi-hc': { subagent: { harnesses: {} } } }]) {
    const missing = evaluateSubagentPolicySettings(settings, { settingsPath: missingPath });
    assert.equal(missing.ok, false);
    if (!missing.ok) {
      assert.equal(missing.kind, 'unconfigured');
      assert.equal(missing.path, missingPath);
      assert.match(missing.message, /not configured/i);
      assert.match(missing.message, /harness "pi"/);
      assert.match(missing.message, /Ask the user to configure/i);
      assert.match(missing.message, /pi-hc\.subagent\.harnesses\.pi/);
      assert.match(missing.message, /project \.pi\/settings\.json override takes precedence/i);
      assert.match(missing.message, /"models"/);
      assert.match(missing.message, /"thinkingLevels"/);
      assert.match(missing.message, /"contextWindow"/);
      assert.ok(missing.message.includes(missingPath));
    }
  }

  const invalid = evaluateSubagentPolicySettings(piSettings({ models: ['magpie/cheap'] }), { settingsPath: missingPath });
  assert.equal(invalid.ok, false);
  if (!invalid.ok) {
    assert.equal(invalid.kind, 'invalid');
    assert.match(invalid.message, /invalid pi-hc subagent policy in effective Pi settings/);
    assert.match(invalid.message, /project \.pi\/settings\.json overrides it when present/);
    assert.match(invalid.message, /thinkingLevels is required/);
    assert.match(invalid.message, /Ask the user to fix the effective Pi settings/i);
    assert.match(invalid.message, /Expected shape/);
  }

  const configured = evaluateSubagentPolicySettings(piSettings({
    models: ['magpie/cheap'],
    thinkingLevels: ['low', 'high'],
    contextWindow: 64_000,
  }), { settingsPath: missingPath });
  assert.deepEqual(configured, {
    ok: true,
    path: missingPath,
    policy: { models: ['magpie/cheap'], thinkingLevels: ['low', 'high'], contextWindow: 64_000 },
  });

  for (const settings of [undefined, null, {}, piSettings({ models: ['magpie/cheap'], thinkingLevels: ['low'] })]) {
    assert.deepEqual(evaluateExternalPolicySettings(settings, 'codefree-o', { settingsPath: missingPath }), {
      ok: true,
      path: missingPath,
      configured: false,
      policy: { models: [] },
    });
  }
  assert.deepEqual(evaluateExternalPolicySettings({
    'pi-hc': { subagent: { harnesses: { 'codefree-o': { models: ['codefree/a', 'codefree/b'] } } } },
  }, 'codefree-o', { settingsPath: missingPath }), {
    ok: true,
    path: missingPath,
    configured: true,
    policy: { models: ['codefree/a', 'codefree/b'] },
  });
  const externalInvalid = evaluateExternalPolicySettings({
    'pi-hc': { subagent: { harnesses: { 'codefree-o': { thinkingLevels: ['high'] } } } },
  }, 'codefree-o', { settingsPath: missingPath });
  assert.equal(externalInvalid.ok, false);
  if (!externalInvalid.ok) {
    assert.equal(externalInvalid.kind, 'invalid');
    assert.match(externalInvalid.message, /only supported for the "pi" harness/);
  }
});

test('subagent policy: system settings path uses PI_CODING_AGENT_DIR when present', () => {
  assert.equal(subagentSettingsPath({ PI_CODING_AGENT_DIR: join('fixture-root', 'agent') }), join('fixture-root', 'agent', 'settings.json'));
});

test('subagent policy: model/thinking/context helpers enforce Pi allowlists and defaults', () => {
  assert.throws(() => assertPolicyModel('magpie/expensive', policy), /model "magpie\/expensive" is not allowed.*harnesses\.pi.*magpie\/cheap, magpie\/other/);
  assert.throws(() => assertPolicyModel('magpie/expensive', policy, 'agent profile model'), /agent profile model "magpie\/expensive" is not allowed/);
  assert.throws(() => assertPolicyThinking('xhigh', policy), /Thinking level "xhigh" is not allowed.*low, medium, high/);

  assert.equal(resolveSpawnPolicyModel(policy, { masterModel: 'magpie/other' }), 'magpie/other');
  assert.equal(resolveSpawnPolicyModel(policy, { masterModel: 'expensive/parent' }), 'magpie/cheap');
  assert.equal(resolveSpawnPolicyModel(policy, { explicitModel: 'magpie/other', masterModel: 'expensive/parent' }), 'magpie/other');
  assert.throws(
    () => resolveSpawnPolicyModel(policy, { explicitModel: 'expensive/model' }),
    /model "expensive\/model" is not allowed/,
  );
  assert.throws(
    () => resolveSpawnPolicyModel(policy, { profileModel: 'expensive/profile', explicitModel: 'magpie/cheap' }),
    /agent profile model "expensive\/profile" is not allowed/,
  );

  assert.equal(resolveResumePolicyModel(policy, 'magpie/other'), 'magpie/other');
  assert.equal(resolveResumePolicyModel(policy, null), 'magpie/cheap');
  assert.throws(() => resolveResumePolicyModel(policy, 'expensive/model'), /not allowed/);
  assert.equal(resolveResumePolicyThinking(policy, 'high'), 'high');
  assert.equal(resolveResumePolicyThinking(policy, null), 'low');
  assert.throws(() => resolveResumePolicyThinking(policy, 'max'), /not allowed/);

  assert.equal(resolvePolicyContextWindow(policy, null), 100_000);
  assert.equal(resolvePolicyContextWindow(policy, 64_000), 64_000);
  assert.throws(() => resolvePolicyContextWindow(policy, 200_000), /exceeds configured pi-hc\.subagent\.harnesses\.pi\.contextWindow limit 100000/);
  const uncapped = { ...policy, contextWindow: null };
  assert.equal(resolvePolicyContextWindow(uncapped, null), null);
  assert.equal(resolvePolicyContextWindow(uncapped, 999_999), 999_999);
});

test('subagent policy: external model helpers enforce optional allowlists and defaults', () => {
  const unconfigured = { models: [] };
  assert.equal(resolveExternalSpawnPolicyModel(unconfigured, { harnessId: 'codefree-o' }), null, 'no allowlist uses Herdr default');
  assert.throws(
    () => assertExternalPolicyModel('codefree/a', unconfigured, 'codefree-o'),
    /model "codefree\/a" is not allowed by pi-hc\.subagent\.harnesses\.codefree-o policy.*configure models.*or omit "model"/,
  );
  assert.throws(
    () => resolveExternalSpawnPolicyModel(unconfigured, { harnessId: 'codefree-o', explicitModel: 'codefree/a' }),
    /not allowed/,
  );
  const configured = { models: ['codefree/a', 'codefree/b'] };
  assert.equal(resolveExternalSpawnPolicyModel(configured, { harnessId: 'codefree-o' }), 'codefree/a');
  assert.equal(resolveExternalSpawnPolicyModel(configured, { harnessId: 'codefree-o', explicitModel: 'codefree/b' }), 'codefree/b');
  assert.throws(
    () => resolveExternalSpawnPolicyModel(configured, { harnessId: 'codefree-o', explicitModel: 'codefree/c' }),
    /allowed models: codefree\/a, codefree\/b/,
  );
});

test('subagent policy: shared CLI/UI input parsers and thinking allowlist summaries', () => {
  assert.deepEqual(parseModelIdList(' magpie/a, magpie/a  magpie/b '), ['magpie/a', 'magpie/b']);
  assert.deepEqual(parseModelIdList(' , '), []);
  assert.deepEqual(parseContextWindowInput('200000'), { ok: true, value: 200_000 });
  for (const cleared of ['', 'none', 'off', 'clear', 'unlimited', '-']) {
    assert.deepEqual(parseContextWindowInput(cleared), { ok: true, value: null }, cleared);
  }
  for (const bad of ['0', 'abc', '1.5', '-5']) {
    const result = parseContextWindowInput(bad);
    assert.equal(result.ok, false, bad);
    if (!result.ok) assert.match(result.error, /contextWindow must be a positive integer/);
  }
  assert.deepEqual(parseThinkingCeilingInput('high'), { ok: true, ceiling: 'high' });
  const emptyThinking = parseThinkingCeilingInput('  ');
  assert.equal(emptyThinking.ok, false);
  if (!emptyThinking.ok) assert.match(emptyThinking.error, /expected one thinking level/);
  const multiThinking = parseThinkingCeilingInput('low,high');
  assert.equal(multiThinking.ok, false);
  if (!multiThinking.ok) assert.match(multiThinking.error, /single thinking level/);
  const badThinking = parseThinkingCeilingInput('turbo');
  assert.equal(badThinking.ok, false);
  if (!badThinking.ok) assert.match(badThinking.error, /invalid thinking level "turbo"/);

  assert.equal(formatThinkingAllowlist(['off', 'minimal', 'low']), '<= low（off, minimal, low）');
  assert.equal(formatThinkingAllowlist(['low', 'high']), '自定义（low, high）');
  assert.equal(formatThinkingAllowlist([]), '(未设置)');
  assert.equal(isThinkingAllowlistUpTo(['off', 'minimal', 'low'], 'low'), true);
  assert.equal(isThinkingAllowlistUpTo(['off', 'low'], 'low'), false);
  assert.equal(isPositiveContextWindow(64_000), true);
  assert.equal(isPositiveContextWindow(0), false);
  assert.equal(isPositiveContextWindow('1'), false);
  assert.deepEqual(sanitizeModelIds([' a/b ', '', 'c/d', 'a/b', 7]), ['a/b', 'c/d']);
  assert.deepEqual(sanitizeThinkingLevels(['high', 'turbo', 'low', 'high']), ['low', 'high']);
  assert.deepEqual(sanitizeThinkingLevels('not-array'), []);
});
