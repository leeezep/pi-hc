/** Agent profiles: launch metadata/scope args, tool mapping, flag loading, prompt/skills application. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AGENT_PROFILE_FLAG,
  childProfileArgs,
  installAgentProfile,
  parseAgentLaunch,
  piHcAgentTools,
  planChildProfile,
  readLaunchedAgent,
  reviveProfileArgs,
  selectProfileModel,
  selectProfileThinking,
} from '../src/agent-profiles.ts';
import { delegationScopeEvent, parseAgentProfile } from '@johnnywu/pi-agent-profiles';
import { fakePi, fire } from './test-utils.ts';

function tempDir(t: { after(fn: () => void): void }, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const PROFILE = parseAgentProfile(`---
name: reviewer
description: Review changes.
models: anthropic/claude-*, magpie/claude/*
thinking: high
thinkingLevels: medium, high
tools: read, grep
skills: review-*
systemPrompt: append
allowedAgents: reviewer
maxDepth: 2
---

Review the changes.
`, '/profiles/reviewer.md');

test('piHcAgentTools keeps hc_agents available in allowlist and modifier modes, respecting an explicit exclusion', () => {
  assert.deepEqual(piHcAgentTools([]), []);
  assert.deepEqual(piHcAgentTools(['read', 'grep']), ['read', 'grep', 'hc_agents', 'hc_agent']);
  assert.deepEqual(piHcAgentTools(['read', 'hc_agents']), ['read', 'hc_agents', 'hc_agent']);
  assert.deepEqual(piHcAgentTools(['read', '*']), ['read', '*']);
  assert.deepEqual(piHcAgentTools(['+read', '-write']), ['+read', '-write', '+hc_agents', '+hc_agent']);
  assert.deepEqual(piHcAgentTools(['+read', '+hc_agents']), ['+read', '+hc_agents', '+hc_agent']);
  assert.deepEqual(piHcAgentTools(['+read', '-hc_agents']), ['+read', '-hc_agents', '+hc_agent']);
  assert.deepEqual(piHcAgentTools(['+read', '-hc_agent']), ['+read', '-hc_agent', '+hc_agents']);
  assert.deepEqual(piHcAgentTools(['read', 'agents']), ['read', 'hc_agents', 'hc_agent'], 'legacy agents profile entry normalizes');
  assert.deepEqual(piHcAgentTools(['+read', '-agents']), ['+read', '-hc_agents', '+hc_agent'], 'legacy exclusion normalizes');
});

test('selectProfileThinking validates a requested model suffix level against the profile and supports max', () => {
  assert.equal(selectProfileThinking(undefined, undefined), null);
  assert.equal(selectProfileThinking(undefined, 'max'), 'max');
  assert.throws(() => selectProfileThinking(undefined, 'bogus'), /Supported levels/);
  assert.equal(selectProfileThinking(PROFILE, undefined), 'high');
  assert.equal(selectProfileThinking(PROFILE, 'medium'), 'medium');
  assert.throws(() => selectProfileThinking(PROFILE, 'max'), /not allowed for agent "reviewer"/);
  const unrestricted = parseAgentProfile('---\nname: free\nthinking: low\n---\n', '/p/free.md');
  assert.equal(selectProfileThinking(unrestricted, 'max'), 'max');
});

test('selectProfileModel validates requested models against the profile list and picks wildcard defaults', () => {
  assert.equal(selectProfileModel(undefined, 'x/y', () => []), null);
  const noModels = parseAgentProfile('---\nname: plain\n---\n', '/p/plain.md');
  assert.equal(selectProfileModel(noModels, 'x/y', () => []), null);
  assert.equal(selectProfileModel(PROFILE, 'anthropic/claude-sonnet', () => []), 'anthropic/claude-sonnet');
  assert.throws(() => selectProfileModel(PROFILE, 'openai/gpt-6', () => []), /not allowed for agent "reviewer"/);
  assert.equal(
    selectProfileModel(PROFILE, undefined, () => [
      { provider: 'anthropic', id: 'claude-sonnet-4' },
      { provider: 'magpie', id: 'claude-haiku' },
    ]),
    'anthropic/claude-sonnet-4',
  );
});

test('childProfileArgs marks every child with depth scope and carries profile identity/tools/context flags', async (t) => {
  const dir = tempDir(t, 'pi-hc-profile-');
  const file = join(dir, 'reviewer.md');
  const content = `---\nname: reviewer\ntools: read, grep\nsystemPrompt: replace-all\nallowedAgents: reviewer, other\nmaxDepth: 3\n---\n\nBody.\n`;
  writeFileSync(file, content);
  const profile = parseAgentProfile(content, file);

  const bare = await childProfileArgs(undefined, { depth: 0 });
  assert.equal(bare[0], `--${AGENT_PROFILE_FLAG}`);
  const bareLaunch = JSON.parse(bare[1]!) as Record<string, unknown>;
  assert.equal(bareLaunch.depth, 1);
  assert.equal('filePath' in bareLaunch, false);
  assert.equal(bare.includes('--tools'), false);

  const args = await childProfileArgs(profile, { depth: 1, maxDepth: 2, allowedAgents: ['reviewer'] });
  const launch = JSON.parse(args[1]!) as { filePath: string; digest: string; depth: number; maxDepth: number; allowedAgents: string[] };
  assert.equal(launch.filePath, file);
  assert.match(launch.digest, /^[a-f0-9]{64}$/);
  assert.equal(launch.depth, 2);
  assert.equal(launch.maxDepth, 2, 'inherited limit caps the profile maxDepth');
  assert.deepEqual(launch.allowedAgents, ['reviewer'], 'inherited allowedAgents narrows the profile list');
  assert.equal(args.includes('--no-context-files'), true);
  assert.equal(args[args.indexOf('--tools') + 1], 'read,grep,find,ls,hc_agents');
  const loaded = await readLaunchedAgent(file, launch.digest);
  assert.equal(loaded.name, 'reviewer');

  writeFileSync(file, content.replace('Body.', 'Changed body.'));
  await assert.rejects(readLaunchedAgent(file, launch.digest), /changed after launch/);
});

test('installAgentProfile applies prompt/skills for a launched profile and aborts on a changed definition', async (t) => {
  const dir = tempDir(t, 'pi-hc-profile-session-');
  const file = join(dir, 'reviewer.md');
  const content = `---\nname: reviewer\nthinking: high\nskills: review-*\nsystemPrompt: append\ndebug: true\n---\n\nReview carefully.\n`;
  writeFileSync(file, content);
  const profile = parseAgentProfile(content, file);
  const args = await childProfileArgs(profile, { depth: 0 });
  const launch = args[1]!;

  const pi = fakePi();
  pi.flags.set(AGENT_PROFILE_FLAG, launch);
  const runtime = installAgentProfile(pi as never);
  const notified: Array<[string, string | undefined]> = [];
  let aborted = 0;
  const ctx = {
    cwd: dir,
    ui: { notify: (message: string, level?: string) => notified.push([message, level]) },
    abort: () => { aborted += 1; },
  };
  await fire(pi, 'session_start', { reason: 'startup' }, ctx);
  assert.equal(runtime.getLaunch()?.depth, 1);
  assert.equal(runtime.getProfile()?.name, 'reviewer');

  const options = {
    selectedTools: ['read'],
    hiddenTools: [],
    toolSnippets: {},
    toolGuidelines: {},
    promptGuidelines: [],
    appendSystemPrompt: '',
    sections: {},
    contextFiles: [],
    skills: [{ name: 'review-kotlin', description: 'x' }],
  };
  const event = { type: 'before_agent_start', systemPrompt: 'FULL PROMPT', systemPromptOptions: options };
  await fire(pi, 'before_agent_start', event, ctx);
  assert.match(options.appendSystemPrompt, /Review carefully\./);
  assert.deepEqual(options.skills, [{ name: 'review-kotlin', description: 'x' }]);
  assert.equal(readFileSync(join(dir, 'debug-system-prompt.md'), 'utf8'), 'FULL PROMPT');

  // A definition edited after launch fails at session_start and aborts the next run.
  writeFileSync(file, content.replace('Review carefully.', 'Changed.'));
  await fire(pi, 'session_start', { reason: 'startup' }, ctx);
  assert.match(notified.at(-1)?.[0] ?? '', /changed after launch/);
  await fire(pi, 'before_agent_start', event, ctx);
  assert.equal(aborted, 1);
});

test('installAgentProfile with no flag leaves the session unprofiled', async () => {
  const pi = fakePi();
  const runtime = installAgentProfile(pi as never);
  await fire(pi, 'session_start', { reason: 'startup' }, {});
  assert.equal(runtime.getLaunch(), undefined);
  assert.equal(runtime.getProfile(), undefined);
});


test('childProfileArgs preserves an empty inherited allowedAgents list and parseAgentLaunch validates metadata', async (t) => {
  const dir = tempDir(t, 'pi-hc-profile-empty-');
  const file = join(dir, 'scoped.md');
  writeFileSync(file, `---\nname: scoped\nallowedAgents: reviewer\n---\n\nBody.\n`);
  const profile = parseAgentProfile(readFileSync(file, 'utf8'), file);
  const plan = await planChildProfile(profile, { depth: 0, allowedAgents: ['other'] });
  assert.deepEqual(plan.launch.allowedAgents, []);
  const parsed = JSON.parse(plan.args[1]!) as { allowedAgents: string[] };
  assert.deepEqual(parsed.allowedAgents, [], 'an empty allowlist must survive JSON transport');
  assert.deepEqual(parseAgentLaunch(plan.launch), plan.launch);
  assert.equal(parseAgentLaunch({ depth: -1 }), undefined);
  assert.equal(parseAgentLaunch({ depth: 1, allowedAgents: [3] }), undefined);
  assert.equal(parseAgentLaunch(null), undefined);
});

test('installAgentProfile listens to pi --agent delegation scope events and narrows the launch scope', async (t) => {
  const dir = tempDir(t, 'pi-hc-profile-scope-');
  const file = join(dir, 'scoped.md');
  const content = `---\nname: scoped\nallowedAgents: reviewer, other\nmaxDepth: 3\n---\n\nBody.\n`;
  writeFileSync(file, content);
  const profile = parseAgentProfile(content, file);
  const args = await childProfileArgs(profile, { depth: 1, maxDepth: 2, allowedAgents: ['reviewer', 'other'] });
  const pi = fakePi();
  pi.flags.set(AGENT_PROFILE_FLAG, args[1]!);
  const runtime = installAgentProfile(pi as never);
  await fire(pi, 'session_start', { reason: 'startup' }, {});
  assert.deepEqual(runtime.getScope(), { depth: 2, maxDepth: 2, allowedAgents: ['reviewer', 'other'], filePath: file, digest: runtime.getLaunch()?.digest });

  pi.events.emit(delegationScopeEvent, { allowedAgents: ['other'], maxDepth: 1 });
  const narrowed = runtime.getScope();
  assert.equal(narrowed?.depth, 2);
  assert.equal(narrowed?.maxDepth, 2, 'profile depth limit owns the tighter bound here');
  assert.deepEqual(narrowed?.allowedAgents, ['other']);

  pi.events.emit(delegationScopeEvent, { allowedAgents: [], maxDepth: 0 });
  const stopped = runtime.getScope();
  assert.equal(stopped?.depth, 2);
  assert.equal(stopped?.maxDepth, 1, 'depth 2 with maxDepth 0 is already below the fresh limit');
  assert.deepEqual(stopped?.allowedAgents, [], 'empty allowedAgents blocks every target');

  const root = fakePi();
  const rootRuntime = installAgentProfile(root as never);
  root.events.emit(delegationScopeEvent, { allowedAgents: ['reviewer'], maxDepth: 0 });
  assert.deepEqual(rootRuntime.getScope(), { depth: 0, maxDepth: -1, allowedAgents: ['reviewer'] });
});

test('reviveProfileArgs restores tools/context flags from the persisted launch identity and rejects edits', async (t) => {
  const dir = tempDir(t, 'pi-hc-profile-revive-');
  const file = join(dir, 'reviewer.md');
  const content = `---\nname: reviewer\ntools: read, grep\nsystemPrompt: replace-all\nallowedAgents: reviewer\nmaxDepth: 2\n---\n\nBody.\n`;
  writeFileSync(file, content);
  const profile = parseAgentProfile(content, file);
  const plan = await planChildProfile(profile, { depth: 0 });
  assert.equal(plan.args.includes('--no-context-files'), true);
  assert.equal(plan.args[plan.args.indexOf('--tools') + 1], 'read,grep,hc_agents,hc_agent');
  const revived = await reviveProfileArgs(plan.launch);
  assert.equal(revived[0], `--${AGENT_PROFILE_FLAG}`);
  assert.deepEqual(JSON.parse(revived[1]!), plan.launch);
  assert.equal(revived.includes('--no-context-files'), true);
  assert.equal(revived[revived.indexOf('--tools') + 1], 'read,grep,hc_agents,hc_agent');
  assert.deepEqual(await reviveProfileArgs(undefined), []);

  writeFileSync(file, content.replace('Body.', 'Edited body.'));
  await assert.rejects(reviveProfileArgs(plan.launch), /changed after launch/);
});
