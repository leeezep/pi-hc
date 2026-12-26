/** Lean subagent tool: hc terminal launch, PTY prompt send, profile args, cleanup and resume. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadAgentDefinitions, parseAgentProfile } from '@johnnywu/pi-agent-profiles';
import { AGENT_PROFILE_FLAG, planChildProfile } from '../src/agent-profiles.ts';
import type { CoreClientLike, TerminalInfo } from '../src/core-client.ts';
import { appendHistory, preferredHistoryFile, readHistory } from '../src/history-store.ts';
import { registerSubagentTool } from '../src/subagent-tool.ts';
import type { ResolvedWorktree, WorktreeManager, WorktreeRequest } from '../src/worktree.ts';
import {
  SESSION_FILE_LABEL_KEY,
  SESSION_ID_LABEL_KEY,
} from '../src/transcript-core.ts';
import { TempHome, assertStructured, fakeCore, fakePi, fakeWatch, terminalInfo, type FakePi } from './test-utils.ts';

interface ToolResult { content: Array<{ text: string }>; details: Record<string, unknown> }
const execute = (pi: FakePi, params: Record<string, unknown>, ctx: unknown = { cwd: '/repo' }) =>
  pi.tools.get('hc_agent')!.execute!('tc', params, undefined, undefined, ctx) as Promise<ToolResult>;

const DEFAULT_TEST_SUBAGENT_POLICY = {
  harnesses: {
    pi: {
      models: ['magpie/model-x', 'anthropic/claude-sonnet', 'magpie/parent-model'],
      thinkingLevels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    },
  },
};

function setPiHc(pi: FakePi, patch: Record<string, unknown>): void {
  const current = pi.settings['pi-hc'] && typeof pi.settings['pi-hc'] === 'object' && !Array.isArray(pi.settings['pi-hc'])
    ? pi.settings['pi-hc'] as Record<string, unknown>
    : {};
  pi.settings['pi-hc'] = { ...current, ...patch };
}

function subagentPi(): FakePi {
  const pi = fakePi();
  setPiHc(pi, { subagent: structuredClone(DEFAULT_TEST_SUBAGENT_POLICY) });
  return pi;
}

function setup(t: { after(fn: () => void): void }) {
  const home = new TempHome('pi-hc-subagent-');
  const repo = mkdtempSync(join(tmpdir(), 'pi-hc-subagent-repo-'));
  t.after(() => { home.dispose(); rmSync(repo, { recursive: true, force: true }); });
  return { home, repo, base: { socketPath: '/tmp/hc.sock', terminalId: 't0' } };
}

function fakeChild(labels: Record<string, string>, sessionFile: string): TerminalInfo {
  return terminalInfo({
    id: 't2',
    parent: 't0',
    state: 'live',
    status: 'idle',
    labels: {
      ...labels,
      [SESSION_FILE_LABEL_KEY]: sessionFile,
      [SESSION_ID_LABEL_KEY]: 'child-session',
    },
  });
}

test('subagent spawn: launches a core terminal with agent/task labels, waits for session, sends prompt via hc send and records history', async (t) => {
  const { home, repo, base } = setup(t);
  const sessionFile = join(repo, 'child-session.jsonl');
  const runCalls: Array<Parameters<CoreClientLike['run']>[0]> = [];
  const sendCalls: Array<{ target: string; text: string }> = [];
  let current = terminalInfo({ id: 't2', parent: 't0', labels: {} });
  const client = fakeCore({
    run: async (opts) => {
      runCalls.push(opts);
      current = terminalInfo({ id: 't2', parent: 't0', labels: { ...opts.labels } });
      return current;
    },
    getTerminal: async (id) => (id === 't2' ? fakeChild(current.labels, sessionFile) : null),
    send: async (target, text) => { sendCalls.push({ target, text }); },
    watchChildren: () => fakeWatch({ connected: false }),
  });
  const pi = subagentPi();
  registerSubagentTool(pi as never, {
    client,
    env: base,
    extPath: '/ext.ts',
    getSessionId: () => 'master-session-id',
    readinessTimeoutMs: 500,
  });
  const result = await execute(pi, { action: 'spawn', description: 'fix bug', prompt: 'do the thing', thinking: 'high' }, {
    cwd: repo,
    model: { provider: 'magpie', id: 'model-x' },
    thinkingLevel: 'low',
    sessionManager: { getSessionDir: () => join(home.path, 'sessions') },
  });
  assert.equal(runCalls.length, 1);
  const run = runCalls[0]!;
  assert.ok(run.argv!.includes('--session-dir'));
  assert.equal(run.env!.PI_HC_SUBAGENT, '1');
  const delegation = JSON.parse(run.env!.PI_HC_DELEGATION!) as Record<string, unknown>;
  assert.equal(delegation.parentPaneId, 't0');
  assert.equal(delegation.parentSessionId, 'master-session-id');
  assert.equal(delegation.description, 'fix bug');
  assert.equal(delegation.taskId, result.details.taskId);
  assert.equal(run.name, 'fix-bug');
  assert.equal(run.env!.PI_HC_CONTEXT_WINDOW, undefined);
  assert.deepEqual(run.labels, {
    'pihc.agent': '1', 'pihc.harness': 'pi', 'pihc.depth': '1', 'pihc.max-depth': '2', 'pihc.task': 'fix bug',
    'pihc.task-id': result.details.taskId, 'pihc.launch-model': result.details.model, 'pihc.launch-thinking': 'high',
  });
  assert.deepEqual(sendCalls, [{ target: 't2', text: 'do the thing' }], 'prompt goes through terminal.send, not a pipe');
  assert.equal(result.details.paneId, 't2');
  assert.equal(result.details.slug, 'fix-bug');
  assertStructured(pi.tools.get('hc_agent')!, result);
  assert.equal(run.argv![run.argv!.indexOf('--thinking') + 1], 'high', 'explicit thinking wins over the parent level');
  assert.equal(result.details.thinking, 'high');
  assert.match(result.content[0]!.text, /thinking high/);
  const history = readHistory(preferredHistoryFile(home.path, repo));
  assert.equal(history.length, 1);
  assert.equal(history[0]!.description, 'fix bug');
  assert.equal(history[0]!.sessionFile, sessionFile);
  assert.equal(history[0]!.thinking, 'high');
  assert.equal(history[0]!.status, 'running');
});

test('subagent spawn: contextWindow override is validated, passed via env, persisted and restored on resume', async (t) => {
  const { home, repo, base } = setup(t);
  const sessionFile = join(repo, 'ctx-session.jsonl');
  writeFileSync(sessionFile, '{}\n');
  const runCalls: Array<Parameters<CoreClientLike['run']>[0]> = [];
  let current = terminalInfo({ id: 't2', parent: 't0', labels: {} });
  const client = fakeCore({
    run: async (opts) => {
      runCalls.push(opts);
      current = terminalInfo({ id: 't2', parent: 't0', labels: { ...opts.labels } });
      return current;
    },
    getTerminal: async () => fakeChild(current.labels, sessionFile),
    watchChildren: () => fakeWatch({ connected: false }),
  });
  const pi = subagentPi();
  registerSubagentTool(pi as never, {
    client,
    env: base,
    extPath: '/ext.ts',
    getSessionId: () => 'master-id',
    readinessTimeoutMs: 500,
  });
  for (const bad of [0, -1, 1.5, 'abc']) {
    await assert.rejects(
      execute(pi, { action: 'spawn', description: 'bad ctx', prompt: 'p', contextWindow: bad, thinking: 'medium' }, { cwd: repo }),
      /contextWindow` must be a positive integer/,
    );
  }
  assert.equal(runCalls.length, 0, 'invalid contextWindow never creates a terminal');

  const result = await execute(pi, { action: 'spawn', description: 'ctx task', prompt: 'go', contextWindow: 200_000, thinking: 'medium' }, {
    cwd: repo,
    sessionManager: { getSessionDir: () => join(home.path, 'sessions') },
  });
  assert.equal(runCalls.length, 1);
  assert.equal(runCalls[0]!.env!.PI_HC_CONTEXT_WINDOW, '200000');
  assert.equal(result.details.contextWindow, 200_000);
  assert.match(result.content[0]!.text, /contextWindow 200000 tokens/);
  assertStructured(pi.tools.get('hc_agent')!, result);
  const history = readHistory(preferredHistoryFile(home.path, repo));
  assert.equal(history[0]!.contextWindow, 200_000);

  const resumed = await execute(pi, { action: 'resume', taskId: result.details.taskId }, { cwd: repo });
  assert.equal(runCalls.length, 2);
  assert.equal(runCalls[1]!.env!.PI_HC_CONTEXT_WINDOW, '200000');
  assert.equal(runCalls[1]!.labels?.['pihc.task-id'], result.details.taskId);
  assert.equal(runCalls[1]!.labels?.['pihc.launch-thinking'], result.details.thinking);
  assert.equal(resumed.details.contextWindow, 200_000);
  assertStructured(pi.tools.get('hc_agent')!, resumed);
  assert.equal(readHistory(preferredHistoryFile(home.path, repo)).at(-1)!.contextWindow, 200_000);
});

test('subagent spawn: thinking is required; model :level suffix must match; restored on fresh resume', async (t) => {
  const { home, repo, base } = setup(t);
  const missingSessionFile = join(repo, 'not-created.jsonl');
  const runCalls: Array<Parameters<CoreClientLike['run']>[0]> = [];
  let current = terminalInfo({ id: 't2', parent: 't0', labels: {} });
  const client = fakeCore({
    run: async (opts) => {
      runCalls.push(opts);
      current = terminalInfo({ id: 't2', parent: 't0', labels: { ...opts.labels } });
      return current;
    },
    getTerminal: async () => fakeChild(current.labels, missingSessionFile),
    watchChildren: () => fakeWatch({ connected: false }),
  });
  const pi = subagentPi();
  registerSubagentTool(pi as never, {
    client,
    env: base,
    extPath: '/ext.ts',
    getSessionId: () => 'master-id',
    readinessTimeoutMs: 500,
  });
  const tool = pi.tools.get('hc_agent')!;
  const properties = (tool.parameters as { properties?: Record<string, { description?: string }> }).properties ?? {};
  assert.ok(properties.thinking, 'thinking is a first-class tool parameter');
  assert.equal('effort' in properties, false, 'effort is not a separate tool parameter');
  const thinkingDescription = properties.thinking.description ?? '';
  assert.match(thinkingDescription, /REQUIRED/i);
  assert.match(thinkingDescription, /medium or high/i);
  assert.match(thinkingDescription, /xhigh or max/i);
  assert.match(thinkingDescription, /architecture design/i);
  assert.match(thinkingDescription, /DeepSeek V4\.1.*high/i);
  const toolDescription = typeof tool.description === 'string' ? tool.description : '';
  assert.match(toolDescription, /`thinking` is REQUIRED/i);
  assert.match(toolDescription, /DeepSeek V4\.1 should use high/i);
  assert.match(toolDescription, /xhigh or max only for very strong tasks/i);
  assert.match(toolDescription, /:level suffix/i);
  assert.match(toolDescription, /sibling workers/i);
  assert.match(toolDescription, /siblings cannot read each other/i);
  assert.match(toolDescription, /direct children.*state the route|state the route.*direct children/i);
  assert.match(toolDescription, /git worktree/i);
  assert.match(toolDescription, /worktree "create".*worktree "open"/i);
  assert.match(toolDescription, /pi-hc\.subagent/);
  assert.match(toolDescription, /project `?\.pi\/settings\.json`? overrides/i);
  assert.match(toolDescription, /ask the user to configure it first/i);
  assert.match(toolDescription, /never edit Pi settings files directly/i);
  assert.match(tool.promptSnippet ?? '', /required thinking/i);
  assert.match(tool.promptSnippet ?? '', /per-harness policy/i);
  assert.match(tool.promptSnippet ?? '', /plugin external harnesses are second-class/i);
  assert.match(tool.promptSnippet ?? '', /fork/i);
  assert.ok(tool.promptGuidelines?.some((line) => /`thinking` is REQUIRED/.test(line) && /DeepSeek V4\.1/.test(line) && /architecture design/.test(line)));
  assert.ok(tool.promptGuidelines?.some(line => line.includes('Prefer send') && line.includes('resume by taskId')));
  assert.ok(tool.promptGuidelines?.some(line => line.includes('completion criteria')));
  assert.ok(tool.promptGuidelines?.some((line) => /model :level suffix/.test(line) && /must match thinking/.test(line)));
  assert.ok(tool.promptGuidelines?.some((line) => /pi-hc\.subagent/.test(line) && /missing or invalid/i.test(line) && /never edit settings files directly/i.test(line) && /bin[\\/]pi-hc-settings\.mjs/.test(line) && /--scope project/.test(line)));
  assert.ok(tool.promptGuidelines?.some((line) => /harnessPlugins/.test(line) && /PI_HC_HARNESS_PLUGINS/.test(line) && /do not edit settings directly/i.test(line)));
  assert.ok(tool.promptGuidelines?.some((line) => /project \.pi\/settings\.json override takes precedence/i.test(line)));
  assert.ok(tool.promptGuidelines?.some((line) => /sibling workers/i.test(line) && /direct children/i.test(line)));
  assert.ok(tool.promptGuidelines?.some((line) => /worktree "create"/.test(line) && /worktree "open"/.test(line) && /resume reuses/i.test(line)));
  assert.ok(tool.promptGuidelines?.some((line) => /worktree_branch/.test(line) && /top-level arguments/i.test(line) && /thinking/.test(line)));
  for (const key of ['worktree', 'worktree_branch', 'worktree_base', 'worktree_path']) {
    const property = properties[key] as { description?: string } | undefined;
    assert.ok(property?.description, `${key} input schema documents the worktree option`);
  }
  assert.match((properties.worktree as { description: string }).description, /Cannot be combined with cwd/);
  assert.equal(properties.tab, undefined, 'subagents stay sidebar-only; no app tab placement parameter');
  assert.match((properties.worktree as { description: string }).description, /not accepted by resume/);
  assert.match((properties.worktree_path as { description: string }).description, /exactly one/);
  assert.match((properties.model as { description: string }).description, /pi-hc\.subagent\.harnesses\.pi\.models/);
  assert.match((properties.thinking as { description: string }).description, /pi-hc\.subagent\.harnesses\.pi\.thinkingLevels/);
  assert.match((properties.contextWindow as { description: string }).description, /pi-hc\.subagent\.harnesses\.pi\.contextWindow/);

  await assert.rejects(
    execute(pi, { action: 'spawn', description: 'missing thinking', prompt: 'p', model: ':high' }, { cwd: repo }),
    /`thinking` is required for hc_agent spawn\/fork.*DeepSeek V4\.1/s,
  );
  await assert.rejects(
    execute(pi, { action: 'spawn', description: 'bad thinking', prompt: 'p', thinking: 'turbo' }, { cwd: repo }),
    /Invalid thinking level "turbo"/,
  );
  await assert.rejects(
    execute(pi, { action: 'spawn', description: 'bad suffix', prompt: 'p', thinking: 'high', model: ':ultra' }, { cwd: repo }),
    /Invalid thinking level "ultra"/,
  );
  await assert.rejects(
    execute(pi, { action: 'spawn', description: 'conflicting suffix', prompt: 'p', thinking: 'high', model: 'magpie/model-x:xhigh' }, { cwd: repo }),
    /model suffix ":xhigh" conflicts with thinking "high"/,
  );
  assert.equal(runCalls.length, 0, 'invalid thinking never creates a terminal');

  const result = await execute(pi, {
    action: 'spawn',
    description: 'complex task',
    prompt: 'go',
    thinking: 'xhigh',
    model: 'magpie/model-x:xhigh',
  }, {
    cwd: repo,
    thinkingLevel: 'low',
    sessionManager: { getSessionDir: () => join(home.path, 'sessions') },
  });
  assert.equal(runCalls.length, 1);
  const argv = runCalls[0]!.argv!;
  assert.equal(argv[argv.indexOf('--thinking') + 1], 'xhigh');
  assert.equal(argv[argv.indexOf('--provider') + 1], 'magpie');
  assert.equal(argv[argv.indexOf('--model') + 1], 'model-x');
  assert.match(result.content[0]!.text, /model magpie\/model-x · thinking xhigh/);
  assert.equal(result.details.thinking, 'xhigh');
  assert.equal(result.details.model, 'magpie/model-x');
  let history = readHistory(preferredHistoryFile(home.path, repo));
  assert.equal(history[0]!.thinking, 'xhigh');
  assert.equal(history[0]!.model, 'magpie/model-x');

  const resumed = await execute(pi, { action: 'resume', taskId: result.details.taskId }, { cwd: repo });
  assert.equal(runCalls.length, 2);
  const resumeArgv = runCalls[1]!.argv!;
  assert.equal(resumeArgv.includes('--session'), false, 'missing session file starts a fresh conversation');
  assert.equal(resumeArgv[resumeArgv.indexOf('--thinking') + 1], 'xhigh');
  assert.equal(resumeArgv[resumeArgv.indexOf('--model') + 1], 'model-x');
  assert.equal(resumed.details.thinking, 'xhigh');
  assert.equal(resumed.details.model, 'magpie/model-x');
  history = readHistory(preferredHistoryFile(home.path, repo));
  assert.equal(history.at(-1)!.thinking, 'xhigh');
  assert.equal(history.at(-1)!.model, 'magpie/model-x');

  await execute(pi, { action: 'spawn', description: 'bare suffix', prompt: 'go', thinking: 'minimal', model: ':minimal' }, {
    cwd: repo,
    model: { provider: 'magpie', id: 'parent-model' },
    thinkingLevel: 'high',
    sessionManager: { getSessionDir: () => join(home.path, 'sessions') },
  });
  const bareArgv = runCalls[2]!.argv!;
  assert.equal(bareArgv[bareArgv.indexOf('--thinking') + 1], 'minimal');
  assert.equal(bareArgv[bareArgv.indexOf('--provider') + 1], 'magpie');
  assert.equal(bareArgv[bareArgv.indexOf('--model') + 1], 'parent-model');
});

test('subagent spawn/resume enforce pi-hc.maxThinking from Pi settings', async (t) => {
  const { home, repo, base } = setup(t);
  const sessionFile = join(repo, 'guarded.jsonl');
  writeFileSync(sessionFile, '{}\n');
  const runCalls: Array<Parameters<CoreClientLike['run']>[0]> = [];
  let current = terminalInfo({ id: 't2', parent: 't0', labels: {} });
  const client = fakeCore({
    run: async (opts) => {
      runCalls.push(opts);
      current = terminalInfo({ id: 't2', parent: 't0', labels: { ...opts.labels } });
      return current;
    },
    getTerminal: async () => fakeChild(current.labels, sessionFile),
    watchChildren: () => fakeWatch({ connected: false }),
  });
  const pi = subagentPi();
  registerSubagentTool(pi as never, {
    client,
    env: base,
    extPath: '/ext.ts',
    getSessionId: () => 'master-id',
    readinessTimeoutMs: 500,
  });
  setPiHc(pi, { maxThinking: 'turbo' });
  await assert.rejects(
    execute(pi, { action: 'spawn', description: 'bad config', prompt: 'p', thinking: 'high', model: 'magpie/model-x:high' }, { cwd: repo }),
    /Invalid pi-hc\.maxThinking/,
  );
  setPiHc(pi, { maxThinking: 'high' });
  await assert.rejects(
    execute(pi, { action: 'spawn', description: 'over ceiling', prompt: 'p', thinking: 'xhigh', model: 'magpie/model-x:xhigh' }, { cwd: repo }),
    /exceeds configured maximum "high"/,
  );
  assert.equal(runCalls.length, 0, 'ceiling violations never create a terminal');

  const allowed = await execute(pi, { action: 'spawn', description: 'at ceiling', prompt: 'go', thinking: 'high', model: 'magpie/model-x:high' }, {
    cwd: repo,
    sessionManager: { getSessionDir: () => join(home.path, 'sessions') },
  });
  assert.equal(runCalls.length, 1);
  assert.equal(runCalls[0]!.argv![runCalls[0]!.argv!.indexOf('--thinking') + 1], 'high');

  setPiHc(pi, { maxThinking: 'medium' });
  await assert.rejects(
    execute(pi, { action: 'resume', taskId: allowed.details.taskId }, { cwd: repo }),
    /exceeds configured maximum "medium"/,
  );
  assert.equal(runCalls.length, 1, 'resume ceiling violation never creates a terminal');
});

test('subagent policy: missing or invalid effective config blocks spawn/fork/resume and asks to configure first', async (t) => {
  const { home, repo, base } = setup(t);
  const source = join(repo, 'source.jsonl');
  writeFileSync(source, '{"type":"session","id":"source"}\n');
  let runs = 0;
  const retired: string[] = [];
  const client = fakeCore({
    run: async () => { runs += 1; return terminalInfo({ id: 't2', parent: 't0', labels: {} }); },
    getTerminal: async () => fakeChild({}, join(repo, 'child.jsonl')),
    send: async () => ({ turn: 1, status: 'submitted', started: true }),
    kill: async (id) => { retired.push(`kill:${id}`); },
    remove: async (id) => { retired.push(`remove:${id}`); },
    watchChildren: () => fakeWatch({ connected: false }),
  });
  const pi = fakePi();
  const runtime = registerSubagentTool(pi as never, { client, env: base, extPath: '/ext.ts', getSessionId: () => 'master', readinessTimeoutMs: 500 });
  const configurePrompt = /not configured.*Ask the user to configure.*pi-hc\.subagent/s;
  await assert.rejects(
    execute(pi, { action: 'spawn', description: 'x', prompt: 'p', thinking: 'medium' }, { cwd: repo }),
    configurePrompt,
  );
  await assert.rejects(
    execute(pi, { action: 'fork', description: 'x', prompt: 'p', thinking: 'medium', sessionFile: source }, { cwd: repo }),
    configurePrompt,
  );
  await assert.rejects(
    execute(pi, { action: 'resume', taskId: 'task-missing' }, { cwd: repo }),
    configurePrompt,
  );
  appendHistory(preferredHistoryFile(home.path, repo), {
    taskId: 'task-renew',
    kind: 'task',
    paneId: 'old-pane',
    tabId: '',
    workspaceId: '',
    cwd: repo,
    description: 'old task',
    sessionFile: null,
    launchCommand: [],
    status: 'running',
    createdAt: 1,
  });
  await assert.rejects(
    runtime.renewChild(terminalInfo({ id: 'old-pane', parent: 't0', state: 'live' }), 'next', {}, { cwd: repo }),
    configurePrompt,
  );
  assert.equal(runs, 0, 'missing policy never creates a terminal');
  assert.deepEqual(retired, [], 'missing policy never kills/removes the old child before failing');

  pi.settings['pi-hc'] = { subagent: 'bad' };
  await assert.rejects(
    execute(pi, { action: 'spawn', description: 'x', prompt: 'p', thinking: 'medium' }, { cwd: repo }),
    /invalid pi-hc subagent policy in effective Pi settings.*pi-hc\.subagent must be an object.*Ask the user to fix the effective Pi settings/s,
  );
  pi.settings['pi-hc'] = { subagent: { harnesses: { pi: { models: ['magpie/model-x'] } } } };
  await assert.rejects(
    execute(pi, { action: 'spawn', description: 'x', prompt: 'p', thinking: 'medium' }, { cwd: repo }),
    /invalid pi-hc subagent policy.*thinkingLevels is required/s,
  );
  assert.equal(runs, 0, 'invalid policy never creates a terminal');
});

test('subagent policy: effective settings override the system-level file and enforce model/thinking/contextWindow', async (t) => {
  const { home, repo, base } = setup(t);
  // A raw system-level file allowing an expensive model/thinking must lose to Pi's effective
  // merged settings (project override), which is what pi.getSettings() exposes.
  writeFileSync(join(home.path, 'settings.json'), JSON.stringify({
    'pi-hc': { subagent: { harnesses: { pi: { models: ['magpie/expensive'], thinkingLevels: ['max'] } } } },
  }));
  const sessionFile = join(repo, 'policy-child.jsonl');
  writeFileSync(sessionFile, '{}\n');
  const runs: Array<Parameters<CoreClientLike['run']>[0]> = [];
  let current = terminalInfo({ id: 't2', parent: 't0', labels: {} });
  const client = fakeCore({
    run: async (opts) => {
      runs.push(opts);
      current = terminalInfo({ id: 't2', parent: 't0', labels: { ...opts.labels } });
      return current;
    },
    getTerminal: async () => fakeChild(current.labels, sessionFile),
    send: async () => ({ turn: 1, status: 'submitted', started: true }),
    watchChildren: () => fakeWatch({ connected: false }),
  });
  const pi = fakePi();
  pi.settings['pi-hc'] = {
    subagent: {
      harnesses: {
        pi: {
          model: 'magpie/cheap',
          thinkingLevels: ['low', 'medium', 'high'],
          contextWindow: 100_000,
        },
      },
    },
  };
  registerSubagentTool(pi as never, { client, env: base, extPath: '/ext.ts', getSessionId: () => 'master', readinessTimeoutMs: 500 });
  const ctx = { cwd: repo, model: { provider: 'magpie', id: 'expensive-parent' }, sessionManager: { getSessionDir: () => join(home.path, 'sessions') } };

  await assert.rejects(
    execute(pi, { action: 'spawn', description: 'x', prompt: 'p', thinking: 'medium', model: 'magpie/expensive' }, ctx),
    /model "magpie\/expensive" is not allowed by pi-hc\.subagent\.harnesses\.pi policy; allowed models: magpie\/cheap/,
  );
  await assert.rejects(
    execute(pi, { action: 'spawn', description: 'x', prompt: 'p', thinking: 'max', model: 'magpie/cheap' }, ctx),
    /Thinking level "max" is not allowed by pi-hc\.subagent\.harnesses\.pi policy; allowed thinking levels: low, medium, high/,
  );
  await assert.rejects(
    execute(pi, { action: 'spawn', description: 'x', prompt: 'p', thinking: 'high', model: 'magpie/cheap', contextWindow: 200_000 }, ctx),
    /contextWindow 200000 exceeds configured pi-hc\.subagent\.harnesses\.pi\.contextWindow limit 100000/,
  );
  assert.equal(runs.length, 0, 'policy violations never create a terminal');

  const spawned = await execute(pi, { action: 'spawn', description: 'policy task', prompt: 'go', thinking: 'high' }, ctx);
  assert.equal(runs.length, 1);
  const argv = runs[0]!.argv!;
  assert.equal(argv[argv.indexOf('--provider') + 1], 'magpie', 'policy default model replaces an unlisted parent model');
  assert.equal(argv[argv.indexOf('--model') + 1], 'cheap');
  assert.equal(runs[0]!.env!.PI_HC_CONTEXT_WINDOW, '100000', 'omitted contextWindow uses the configured default');
  assert.equal(spawned.details.model, 'magpie/cheap');
  assert.equal(spawned.details.thinking, 'high');
  assert.equal(spawned.details.contextWindow, 100_000);
  assertStructured(pi.tools.get('hc_agent')!, spawned);
  const rows = readHistory(preferredHistoryFile(home.path, repo));
  assert.equal(rows.at(-1)!.model, 'magpie/cheap');
  assert.equal(rows.at(-1)!.contextWindow, 100_000);

  const resumed = await execute(pi, { action: 'resume', taskId: spawned.details.taskId }, ctx);
  assert.equal(runs.length, 2);
  assert.equal(runs[1]!.env!.PI_HC_CONTEXT_WINDOW, '100000');
  assert.equal(resumed.details.model, 'magpie/cheap');
  assert.equal(resumed.details.thinking, 'high');
  assertStructured(pi.tools.get('hc_agent')!, resumed);

  appendHistory(preferredHistoryFile(home.path, repo), {
    taskId: 'task-policy-bad',
    kind: 'task',
    paneId: 'old-pane',
    tabId: '',
    workspaceId: '',
    cwd: repo,
    description: 'stored disallowed',
    sessionFile: null,
    launchCommand: [],
    model: 'magpie/expensive',
    thinking: 'max',
    contextWindow: 200_000,
    status: 'running',
    createdAt: 1,
  });
  await assert.rejects(
    execute(pi, { action: 'resume', taskId: 'task-policy-bad' }, ctx),
    /model "magpie\/expensive" is not allowed by pi-hc\.subagent\.harnesses\.pi policy/,
  );
  assert.equal(runs.length, 2, 'resume policy violation never creates a terminal');
});

test('subagent spawn: profile validation runs before any terminal side effect; profile args and identity are persisted', async (t) => {
  const { home, repo, base } = setup(t);
  const agentsDir = home.dir('agents');
  const profileFile = join(agentsDir, 'reviewer.md');
  writeFileSync(profileFile, `---\nname: reviewer\ndescription: Review changes.\nthinking: high\nthinkingLevels: medium, high\ntools: read, grep\nsystemPrompt: replace-all\n---\n\nReview carefully.\n`);
  const { agents } = await loadAgentDefinitions({ cwd: repo });
  const profile = agents.find((item) => item.name === 'reviewer');
  assert.ok(profile);

  const runCalls: Array<Parameters<CoreClientLike['run']>[0]> = [];
  const client = fakeCore({
    run: async (opts) => { runCalls.push(opts); return terminalInfo({ id: 't2', parent: 't0', labels: { ...opts.labels } }); },
    getTerminal: async () => fakeChild({}, join(repo, 's.jsonl')),
    watchChildren: () => fakeWatch({ connected: false }),
  });
  const pi = subagentPi();
  registerSubagentTool(pi as never, {
    client,
    env: base,
    extPath: '/ext.ts',
    getSessionId: () => 'master-id',
    readinessTimeoutMs: 500,
  });

  await assert.rejects(
    execute(pi, { action: 'spawn', description: 'x', prompt: 'p', agent: 'missing', thinking: 'medium' }, { cwd: repo }),
    /unknown agent profile "missing"/,
  );
  await assert.rejects(
    execute(pi, { action: 'spawn', description: 'x', prompt: 'p', agent: 'reviewer', thinking: 'max', model: 'anthropic/claude-sonnet:max' }, { cwd: repo }),
    /Thinking level "max" is not allowed for agent "reviewer"/,
  );
  assert.equal(runCalls.length, 0, 'failed validation never creates a terminal');

  const result = await execute(pi, { action: 'spawn', description: 'review pr', prompt: 'review it', agent: 'reviewer', thinking: 'medium' }, { cwd: repo });
  assert.equal(runCalls.length, 1);
  const argv = runCalls[0]!.argv!;
  assert.equal(argv[argv.indexOf('--thinking') + 1], 'medium', 'explicit thinking overrides the profile default');
  const profileIndex = argv.indexOf(`--${AGENT_PROFILE_FLAG}`);
  assert.ok(profileIndex >= 0);
  const launch = JSON.parse(argv[profileIndex + 1]!) as { depth: number; filePath: string; digest: string };
  assert.equal(launch.depth, 1);
  assert.equal(launch.filePath, profileFile);
  assert.match(launch.digest, /^[a-f0-9]{64}$/);
  assert.equal(argv.includes('--no-context-files'), true);
  assert.equal(argv[argv.indexOf('--tools') + 1], 'read,grep,hc_agents,hc_agent');
  assert.match(result.content[0]!.text, /Agent: reviewer — Review changes\./);
  const history = readHistory(preferredHistoryFile(home.path, repo));
  assert.deepEqual(history.at(-1)!.agentProfile, launch);

  const override = await execute(pi, {
    action: 'spawn',
    description: 'review pr 2',
    prompt: 'review it again',
    agent: 'reviewer',
    thinking: 'high',
    model: 'anthropic/claude-sonnet:high',
  }, { cwd: repo });
  assert.equal(runCalls.length, 2);
  const overrideArgv = runCalls[1]!.argv!;
  assert.equal(overrideArgv[overrideArgv.indexOf('--thinking') + 1], 'high');
  assert.equal(overrideArgv[overrideArgv.indexOf('--model') + 1], 'claude-sonnet');
  assert.equal(override.details.thinking, 'high');
});

test('subagent spawn: allowedAgents scope restricts the agent argument', async (t) => {
  const { repo, base } = setup(t);
  const runCalls: unknown[] = [];
  const client = fakeCore({
    run: async (opts) => { runCalls.push(opts); return terminalInfo({ id: 't2', parent: 't0', labels: { ...opts.labels } }); },
    getTerminal: async () => fakeChild({}, join(repo, 's.jsonl')),
    watchChildren: () => fakeWatch({ connected: false }),
  });
  const pi = subagentPi();
  registerSubagentTool(pi as never, {
    client,
    env: base,
    extPath: '/ext.ts',
    getSessionId: () => 'm',
    getAgentLaunch: () => ({ depth: 0, allowedAgents: ['other'] }),
    readinessTimeoutMs: 500,
  });
  await assert.rejects(
    execute(pi, { action: 'spawn', description: 'x', prompt: 'p', agent: 'reviewer', thinking: 'medium' }, { cwd: repo }),
    /choose an allowed agent: other/,
  );
  await assert.rejects(
    execute(pi, { action: 'spawn', description: 'x', prompt: 'p', thinking: 'medium' }, { cwd: repo }),
    /choose an allowed agent: other/,
  );
  assert.equal(runCalls.length, 0);
});

test('subagent spawn: readiness failure or send failure retires the terminal and writes no history', async (t) => {
  const { home, repo, base } = setup(t);
  const retired: string[] = [];
  const client = fakeCore({
    run: async (opts) => terminalInfo({ id: 't2', parent: 't0', labels: { ...opts.labels } }),
    getTerminal: async () => terminalInfo({ id: 't2', parent: 't0', state: 'live', status: 'unknown', labels: {} }),
    kill: async (id) => { retired.push(`kill:${id}`); },
    remove: async (id) => { retired.push(`remove:${id}`); },
    read: async () => ({ text: 'booting', complete: true }),
    watchChildren: () => fakeWatch({ connected: false }),
  });
  const pi = subagentPi();
  registerSubagentTool(pi as never, {
    client,
    env: base,
    extPath: '/ext.ts',
    getSessionId: () => 'm',
    readinessTimeoutMs: 20,
  });
  await assert.rejects(
    execute(pi, { action: 'spawn', description: 'stuck', prompt: 'p', thinking: 'medium' }, { cwd: repo }),
    /did not become ready within/,
  );
  assert.deepEqual(retired, ['kill:t2', 'remove:t2']);
  assert.equal(readHistory(preferredHistoryFile(home.path, repo)).length, 0);
});

test('subagent resume: restores profile args, resumes session, and refuses the master session or reuses a live pane', async (t) => {
  const { home, repo, base } = setup(t);
  const agentsDir = home.dir('agents');
  const profileFile = join(agentsDir, 'reviewer.md');
  writeFileSync(profileFile, `---\nname: reviewer\ntools: read, grep\nsystemPrompt: replace-all\n---\n\nReview.\n`);
  const profile = parseAgentProfile(await readFile(profileFile, 'utf8'), profileFile);
  const plan = await planChildProfile(profile, { depth: 0 });
  const sessionFile = join(repo, 'saved.jsonl');
  writeFileSync(sessionFile, '{}\n');
  const historyFile = preferredHistoryFile(home.path, repo);
  appendHistory(historyFile, {
    taskId: 'task-1234',
    kind: 'task',
    paneId: 'old-pane',
    slug: 'review-pr',
    tabId: '',
    tabName: 'main',
    workspaceId: '',
    cwd: repo,
    description: 'review pr',
    sessionFile,
    launchCommand: [],
    agentProfile: plan.launch,
    status: 'running',
    createdAt: 1,
  });

  const runCalls: Array<Parameters<CoreClientLike['run']>[0]> = [];
  let existing: TerminalInfo[] = [];
  const client = fakeCore({
    listTerminals: async () => existing,
    run: async (opts) => { runCalls.push(opts); return terminalInfo({ id: 't7', parent: 't0', labels: { ...opts.labels } }); },
    getTerminal: async () => fakeChild({}, sessionFile),
    watchChildren: () => fakeWatch({ connected: false }),
  });
  const pi = subagentPi();
  registerSubagentTool(pi as never, {
    client,
    env: base,
    extPath: '/ext.ts',
    getSessionId: () => 'master-self',
    readinessTimeoutMs: 500,
  });

  const resumed = await execute(pi, { action: 'resume', taskId: 'task-1234' }, { cwd: repo });
  assert.equal(resumed.details.paneId, 't7');
  assertStructured(pi.tools.get('hc_agent')!, resumed);
  assert.equal(runCalls.length, 1);
  const argv = runCalls[0]!.argv!;
  assert.equal(argv[argv.indexOf('--session') + 1], sessionFile);
  assert.deepEqual(JSON.parse(argv[argv.indexOf(`--${AGENT_PROFILE_FLAG}`) + 1]!), plan.launch);
  assert.equal(argv.includes('--no-context-files'), true);
  assert.equal(argv[argv.indexOf('--tools') + 1], 'read,grep,hc_agents,hc_agent');
  assert.equal(runCalls[0]!.labels?.['herdr.space'], undefined, 'legacy tabName=main does not rejoin the app space as a pane');
  assert.equal(runCalls[0]!.labels?.['herdr.tab'], undefined, 'legacy tabName=main does not split the parent tab');
  const rows = readHistory(historyFile);
  assert.equal(rows.at(-1)!.paneId, 't7');
  assert.equal(rows.at(-1)!.revivedFrom, 'old-pane');

  // An existing live pane for that session is reused rather than spawning a competing process.
  existing = [terminalInfo({ id: 't9', parent: 't0', labels: { [AGENT_LABEL_KEY]: '1', 'pihc.session': sessionFile } })];
  const reused = await execute(pi, { action: 'resume', taskId: 'task-1234' }, { cwd: repo });
  assert.equal(reused.details.paneId, 't9');
  assertStructured(pi.tools.get('hc_agent')!, reused);
  assert.equal(runCalls.length, 1);

  // A history row attributed to the master's own session is refused.
  appendHistory(historyFile, {
    taskId: 'task-master',
    kind: 'task',
    paneId: 'old',
    tabId: '',
    workspaceId: '',
    cwd: repo,
    description: 'self',
    sessionFile: join(repo, '2026-01-01T00-00-00Z_master-self.jsonl'),
    launchCommand: [],
    status: 'running',
    createdAt: 2,
  });
  await assert.rejects(execute(pi, { action: 'resume', taskId: 'task-master' }, { cwd: repo }), /master's own session/);
});

// Keep import used for label key check.
import { AGENT_LABEL_KEY } from '../src/family-core.ts';

test('subagent fork uses pi --fork with full-session lineage, limits, and no message slicing', async (t) => {
  const { home, repo, base } = setup(t);
  const source = join(repo, 'source.jsonl');
  const childSession = join(repo, 'child.jsonl');
  writeFileSync(source, '{"type":"session","id":"source"}\n');
  const runs: Array<Parameters<CoreClientLike['run']>[0]> = [];
  const client = fakeCore({
    run: async (opts) => {
      runs.push(opts);
      return terminalInfo({ id: 't2', parent: 't0', labels: { ...opts.labels } });
    },
    getTerminal: async () => fakeChild({}, childSession),
    send: async () => ({ turn: 1, status: 'submitted', started: true }),
    watchChildren: () => fakeWatch({ connected: false }),
  });
  const pi = subagentPi();
  registerSubagentTool(pi as never, {
    client, env: base, extPath: '/ext.ts', getSessionId: () => 'master', getSessionFile: () => source,
    readinessTimeoutMs: 500,
  });
  await assert.rejects(
    execute(pi, { action: 'fork', description: 'missing thinking', prompt: 'continue' }, { cwd: repo }),
    /`thinking` is required for hc_agent spawn\/fork/,
  );
  const result = await execute(pi, {
    action: 'fork', description: 'forked investigation', prompt: 'continue', thinking: 'medium', maxTurns: 4, maxSteps: 9,
  }, { cwd: repo });
  const argv = runs[0]!.argv!;
  assert.equal(argv[argv.indexOf('--fork') + 1], source);
  assert.equal(argv.includes('--session'), false);
  assert.equal(runs[0]!.env!.PI_HC_MAX_TURNS, '4');
  assert.equal(runs[0]!.env!.PI_HC_MAX_STEPS, '9');
  assert.equal(result.details.forkedFrom, source);
  assert.equal(result.details.maxTurns, 4);
  assert.equal(result.details.readOnly, false);
  assert.ok(result.details.receipt);
  assertStructured(pi.tools.get('hc_agent')!, result);
  const rows = readHistory(preferredHistoryFile(home.path, repo));
  assert.equal(rows.at(-1)!.forkedFrom, source);
  await assert.rejects(execute(pi, { action: 'fork', description: 'x', prompt: 'p', thinking: 'medium', sessionFile: join(repo, 'missing.jsonl') }, { cwd: repo }), /existing Pi session file/);
});

test('subagent list and help return structured content matching outputSchema', async (t) => {
  const { repo, base } = setup(t);
  const self = terminalInfo({ id: 't0', status: 'idle', statusApp: 'pi', labels: { 'pihc.agent': '1', 'pihc.peer': '1' } });
  const child = terminalInfo({ id: 't2', parent: 't0', status: 'idle', statusApp: 'pi', labels: { 'pihc.agent': '1', 'pihc.task': 'inspect' } });
  const client = fakeCore({
    getTerminal: async (id) => (id === 't0' ? self : id === 't2' ? child : null),
    listTerminals: async () => [self, child],
  });
  const pi = subagentPi();
  registerSubagentTool(pi as never, { client, env: base, extPath: '/ext.ts', getSessionId: () => 'master' });
  const tool = pi.tools.get('hc_agent')!;

  const list = await execute(pi, { action: 'list' }, { cwd: repo });
  assert.match(list.content[0]!.text, /t2 \[live\/idle\] inspect/);
  assertStructured(tool, list);

  const help = await execute(pi, { action: 'help' }, { cwd: repo });
  assert.match(help.content[0]!.text, /hc_agent manual/);
  assert.match(help.content[0]!.text, /REQUIRED `thinking`/);
  assert.match(help.content[0]!.text, /DeepSeek V4\.1 should use `high` only/);
  assert.match(help.content[0]!.text, /worktree — spawn\/fork accept/);
  assert.match(help.content[0]!.text, /resume.*reuses the recorded checkout/i);
  assert.match(help.content[0]!.text, /Policy — Pi settings/);
  assert.match(help.content[0]!.text, /project \.pi\/settings\.json overrides/i);
  assert.match(help.content[0]!.text, /pi-hc\.subagent/);
  assert.match(help.content[0]!.text, /ask the user to configure it first/i);
  assertStructured(tool, help);
});

test('subagent depth-2 rejects but soft tree capacity warns and still spawns', async (t) => {
  const { repo, base } = setup(t);
  let runs = 0;
  let spawned: TerminalInfo | null = null;
  const existing = terminalInfo({ id: 'resident', parent: 't0', status: 'done' });
  const client = fakeCore({
    listTerminals: async () => [terminalInfo({ id: 't0' }), existing, ...(spawned ? [spawned] : [])],
    run: async (opts) => {
      runs += 1;
      spawned = terminalInfo({ id: 'new', parent: 't0', labels: { ...opts.labels } });
      return spawned;
    },
    getTerminal: async (id) => id === 'new' && spawned ? fakeChild(spawned.labels, join(repo, 'new.jsonl')) : null,
    send: async () => ({ turn: 1, status: 'submitted', started: true }),
    watchChildren: () => fakeWatch({ connected: false }),
  });
  const atCapacity = subagentPi();
  setPiHc(atCapacity, { maxActiveSubagents: 1 });
  registerSubagentTool(atCapacity as never, {
    client, env: base, extPath: '/ext.ts', getSessionId: () => 'master', readinessTimeoutMs: 500,
  });
  const allowed = await execute(atCapacity, { action: 'spawn', description: 'x', prompt: 'x', thinking: 'medium' }, { cwd: repo });
  assert.equal(runs, 1, 'soft capacity must never block an explicit spawn');
  const capacity = allowed.details.capacity as { soft: boolean; running: number; limit: number; exceeded: boolean; warning?: string };
  assert.equal(capacity.soft, true);
  assert.equal(capacity.running, 2);
  assert.equal(capacity.limit, 1);
  assert.equal(capacity.exceeded, true);
  assert.match(capacity.warning ?? '', /advisory only and never blocks creation/i);
  assert.match(allowed.content[0]!.text, /pi-hc soft capacity/i);
  assert.ok(allowed.details.receipt, 'spawn still sends its initial prompt');
  assertStructured(atCapacity.tools.get('hc_agent')!, allowed);

  const leaf = subagentPi();
  registerSubagentTool(leaf as never, {
    client, env: base, extPath: '/ext.ts', getSessionId: () => 'master',
    getAgentLaunch: () => ({ depth: 2, maxDepth: 2 }),
  });
  await assert.rejects(execute(leaf, { action: 'spawn', description: 'x', prompt: 'x', thinking: 'medium' }, { cwd: repo }), /cannot spawn beyond maxDepth/);
  assert.equal(runs, 1);
});


test('subagent spawn worktree create binds cwd and Herdr workspace; resume returns to it', async (t) => {
  const { home, repo, base } = setup(t);
  const sessionFile = join(repo, 'worktree-child.jsonl');
  writeFileSync(sessionFile, '{}\n');
  const worktreePath = '/worktrees/repo/feature-x';
  const prepared: ResolvedWorktree = {
    mode: 'create',
    path: worktreePath,
    branch: 'feature/x',
    base: 'main',
    created: true,
    newBranch: true,
    repoRoot: '/repo',
  };
  const prepareCalls: Array<{ cwd: string; request: WorktreeRequest }> = [];
  const rollbackCalls: ResolvedWorktree[] = [];
  const manager: WorktreeManager = {
    prepare: async (cwd, request) => {
      prepareCalls.push({ cwd, request });
      return { ok: true, worktree: prepared };
    },
    rollback: async (worktree) => {
      rollbackCalls.push(worktree);
      return { ok: true };
    },
  };
  const runs: Array<Parameters<CoreClientLike['run']>[0]> = [];
  const sends: Array<{ target: string; text: string }> = [];
  let current = terminalInfo({ id: 't2', parent: 't0', labels: {} });
  const client = fakeCore({
    run: async (opts) => {
      runs.push(opts);
      current = terminalInfo({ id: 't2', parent: 't0', labels: { ...opts.labels } });
      return current;
    },
    getTerminal: async () => fakeChild(current.labels, sessionFile),
    listTerminals: async () => [],
    send: async (target, text) => {
      sends.push({ target, text });
      return { turn: 1, status: 'submitted', started: true };
    },
    watchChildren: () => fakeWatch({ connected: false }),
  });
  const pi = subagentPi();
  registerSubagentTool(pi as never, {
    client,
    env: base,
    extPath: '/ext.ts',
    getSessionId: () => 'master-id',
    getSessionFile: () => join(repo, 'master.jsonl'),
    readinessTimeoutMs: 500,
    worktreeManager: manager,
  });
  const ctx = {
    cwd: '/repo',
    sessionManager: { getSessionDir: () => join(home.path, 'sessions') },
  };
  const result = await execute(pi, {
    action: 'spawn',
    description: 'feature work',
    prompt: 'do work',
    thinking: 'medium',
    worktree: 'create',
    worktree_branch: 'feature/x',
    worktree_base: 'main',
  }, ctx);
  assert.equal(prepareCalls.length, 1);
  assert.equal(prepareCalls[0]!.cwd, '/repo');
  assert.equal(prepareCalls[0]!.request.mode, 'create');
  assert.equal(prepareCalls[0]!.request.branch, 'feature/x');
  assert.equal(prepareCalls[0]!.request.base, 'main');
  assert.equal(prepareCalls[0]!.request.path, null);
  assert.equal(prepareCalls[0]!.request.description, 'feature work');
  assert.equal(prepareCalls[0]!.request.taskId, result.details.taskId);
  assert.equal(runs.length, 1);
  const run = runs[0]!;
  assert.equal(run.cwd, worktreePath, 'worker cwd is bound to the checkout');
  assert.ok(run.argv!.includes('-a'), 'a worktree checkout is trusted project-local for launch');
  const space = run.labels!['herdr.space']!;
  const tab = run.labels!['herdr.tab']!;
  assert.match(space, /^sp[0-9a-f]{32}$/);
  assert.match(tab, /^tb[0-9a-f]{32}$/);
  assert.notEqual(space, 'sp0', 'worktree agent does not inherit the parent workspace');
  assert.equal(run.labels!['pihc.task'], 'feature work');
  const expectedWorktree = {
    mode: 'create',
    path: worktreePath,
    branch: 'feature/x',
    base: 'main',
    created: true,
    repo_root: '/repo',
    space,
    tab,
  };
  assert.deepEqual(result.details.worktree, expectedWorktree);
  assert.match(result.content[0]!.text, /worktree created: \/worktrees\/repo\/feature-x \(branch feature\/x\)/);
  assert.match(result.content[0]!.text, new RegExp(`Herdr space ${space} tab ${tab}`));
  assertStructured(pi.tools.get('hc_agent')!, result);
  assert.deepEqual(sends, [{ target: 't2', text: 'do work' }]);
  const rows = readHistory(preferredHistoryFile(home.path, worktreePath));
  assert.equal(rows.at(-1)!.cwd, worktreePath);
  assert.deepEqual(rows.at(-1)!.worktree, {
    mode: 'create',
    path: worktreePath,
    branch: 'feature/x',
    base: 'main',
    repoRoot: '/repo',
    space,
    tab,
  });

  // Resume keeps the checkout and returns to the recorded Herdr workspace with a fresh tab.
  const resumed = await execute(pi, { action: 'resume', taskId: result.details.taskId }, ctx);
  assert.equal(runs.length, 2);
  assert.equal(runs[1]!.cwd, worktreePath);
  assert.ok(runs[1]!.argv!.includes('-a'), 'resume keeps worktree trust');
  assert.equal(runs[1]!.labels!['herdr.space'], space);
  assert.match(runs[1]!.labels!['herdr.tab']!, /^tb[0-9a-f]{32}$/);
  assert.notEqual(runs[1]!.labels!['herdr.tab'], tab, 'resume opens a fresh tab in the recorded workspace');
  assert.deepEqual(resumed.details.worktree, {
    ...expectedWorktree,
    created: false,
    tab: runs[1]!.labels!['herdr.tab'],
  });
  assertStructured(pi.tools.get('hc_agent')!, resumed);
  assert.equal(readHistory(preferredHistoryFile(home.path, worktreePath)).at(-1)!.worktree!.tab, runs[1]!.labels!['herdr.tab']);

  await assert.rejects(
    execute(pi, { action: 'resume', taskId: result.details.taskId, worktree: 'open', worktree_path: worktreePath }, ctx),
    /only supported with action spawn or fork/,
  );
  assert.equal(runs.length, 2, 'invalid resume options never spawn a terminal');
  assert.equal(rollbackCalls.length, 0, 'successful spawns never roll back the worktree');
});

test('subagent spawn worktree open reuses the workspace showing that checkout', async (t) => {
  const { repo, base } = setup(t);
  const worktreePath = '/worktrees/repo/existing';
  const prepareCalls: WorktreeRequest[] = [];
  const manager: WorktreeManager = {
    prepare: async (_cwd, request) => {
      prepareCalls.push(request);
      return {
        ok: true,
        worktree: {
          mode: 'open',
          path: worktreePath,
          branch: 'feat/existing',
          base: null,
          created: false,
          newBranch: false,
          repoRoot: '/repo',
        },
      };
    },
    rollback: async () => ({ ok: true }),
  };
  const runs: Array<Parameters<CoreClientLike['run']>[0]> = [];
  const client = fakeCore({
    listTerminals: async () => [
      terminalInfo({ id: 't9', state: 'live', cwd: worktreePath, labels: { 'herdr.space': 'sp-existing' } }),
      terminalInfo({ id: 't10', state: 'finished', cwd: worktreePath, labels: { 'herdr.space': 'sp-finished' } }),
    ],
    run: async (opts) => {
      runs.push(opts);
      return terminalInfo({ id: 't2', parent: 't0', labels: { ...opts.labels } });
    },
    getTerminal: async () => fakeChild({}, join(repo, 'existing-child.jsonl')),
    send: async () => ({ turn: 1, status: 'submitted', started: true }),
    watchChildren: () => fakeWatch({ connected: false }),
  });
  const pi = subagentPi();
  registerSubagentTool(pi as never, {
    client,
    env: base,
    extPath: '/ext.ts',
    getSessionId: () => 'master-id',
    readinessTimeoutMs: 500,
    worktreeManager: manager,
  });
  const result = await execute(pi, {
    action: 'spawn',
    description: 'open existing',
    prompt: 'work there',
    thinking: 'medium',
    worktree: 'open',
    worktree_branch: 'feat/existing',
  }, { cwd: repo, sessionManager: { getSessionDir: () => join(repo, 'sessions') } });
  assert.equal(prepareCalls.length, 1);
  assert.equal(prepareCalls[0]!.mode, 'open');
  assert.equal(prepareCalls[0]!.branch, 'feat/existing');
  assert.equal(prepareCalls[0]!.path, null);
  assert.equal(runs.length, 1);
  assert.equal(runs[0]!.cwd, worktreePath);
  assert.ok(runs[0]!.argv!.includes('-a'), 'an opened worktree checkout is trusted project-local');
  assert.equal(runs[0]!.labels!['herdr.space'], 'sp-existing', 'reuses the workspace already showing the checkout');
  assert.match(runs[0]!.labels!['herdr.tab']!, /^tb[0-9a-f]{32}$/);
  assert.equal(result.details.worktree && (result.details.worktree as Record<string, unknown>).created, false);
  assert.equal(result.details.worktree && (result.details.worktree as Record<string, unknown>).space, 'sp-existing');
  assert.match(result.content[0]!.text, /worktree opened: \/worktrees\/repo\/existing \(branch feat\/existing\)/);
  assertStructured(pi.tools.get('hc_agent')!, result);
});

test('subagent spawn worktree validates conflicts before git and rolls back failed creates', async (t) => {
  const { home, repo, base } = setup(t);
  const prepared: ResolvedWorktree = {
    mode: 'create',
    path: '/worktrees/repo/fail',
    branch: 'feat/fail',
    base: null,
    created: true,
    newBranch: true,
    repoRoot: '/repo',
  };
  let prepareCalls = 0;
  const rollbackCalls: ResolvedWorktree[] = [];
  const manager: WorktreeManager = {
    prepare: async () => {
      prepareCalls += 1;
      return { ok: true, worktree: prepared };
    },
    rollback: async (worktree) => {
      rollbackCalls.push(worktree);
      return { ok: true };
    },
  };
  let runCalls = 0;
  const client = fakeCore({
    run: async () => {
      runCalls += 1;
      throw new Error('run failed');
    },
    watchChildren: () => fakeWatch({ connected: false }),
  });
  const pi = subagentPi();
  registerSubagentTool(pi as never, {
    client,
    env: base,
    extPath: '/ext.ts',
    getSessionId: () => 'master-id',
    readinessTimeoutMs: 50,
    worktreeManager: manager,
  });
  const ctx = { cwd: '/repo' };
  await assert.rejects(
    execute(pi, { action: 'spawn', description: 'x', prompt: 'p', thinking: 'medium', worktree: 'create', cwd: '/other' }, ctx),
    /`cwd` cannot be combined with `worktree`/,
  );
  await assert.rejects(
    execute(pi, { action: 'spawn', description: 'x', prompt: 'p', thinking: 'medium', worktree: 'delete' }, ctx),
    /`worktree` must be "create" or "open"/,
  );
  await assert.rejects(
    execute(pi, { action: 'spawn', description: 'x', prompt: 'p', thinking: 'medium', worktree_path: '/wt' }, ctx),
    /`worktree_path` requires `worktree: "create"` or `worktree: "open"`/,
  );
  await assert.rejects(
    execute(pi, { action: 'spawn', description: 'x', prompt: 'p', thinking: 'medium', worktree: 'open' }, ctx),
    /worktree "open" requires exactly one of `worktree_path` or `worktree_branch`/,
  );
  assert.equal(prepareCalls, 0, 'invalid worktree params never touch git');
  assert.equal(runCalls, 0);

  await assert.rejects(
    execute(pi, { action: 'spawn', description: 'will fail', prompt: 'p', thinking: 'medium', worktree: 'create', worktree_branch: 'feat/fail' }, {
      cwd: '/repo',
      sessionManager: { getSessionDir: () => join(repo, 'sessions') },
    }),
    /failed to spawn hc_agent "will fail": run failed/,
  );
  assert.equal(prepareCalls, 1);
  assert.equal(runCalls, 1);
  assert.deepEqual(rollbackCalls, [prepared], 'a failed spawn removes the worktree it created');
  assert.equal(readHistory(preferredHistoryFile(home.path, '/repo')).length, 0, 'failed spawn writes no history');
  assert.equal(readHistory(preferredHistoryFile(home.path, prepared.path)).length, 0);
});

test('subagent spawn worktree returns prepare errors without spawning or rollback', async (t) => {
  const { repo, base } = setup(t);
  let rollbackCalls = 0;
  let runCalls = 0;
  const manager: WorktreeManager = {
    prepare: async () => ({ ok: false, error: 'not inside a git worktree (fatal: not a git repository)' }),
    rollback: async () => {
      rollbackCalls += 1;
      return { ok: true };
    },
  };
  const client = fakeCore({
    run: async () => {
      runCalls += 1;
      return terminalInfo({ id: 't2', parent: 't0', labels: {} });
    },
  });
  const pi = subagentPi();
  registerSubagentTool(pi as never, {
    client,
    env: base,
    extPath: '/ext.ts',
    getSessionId: () => 'master-id',
    worktreeManager: manager,
  });
  await assert.rejects(
    execute(pi, { action: 'spawn', description: 'x', prompt: 'p', thinking: 'medium', worktree: 'create' }, { cwd: repo }),
    /not inside a git worktree/,
  );
  assert.equal(runCalls, 0);
  assert.equal(rollbackCalls, 0);
});

function writeHarnessPlugin(home: TempHome, mode: 'normal' | 'failing-prepare' = 'normal'): string {
  const dir = join(home.path, 'plugins');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'external-plugin.cjs');
  const prepareLaunch = mode === 'failing-prepare'
    ? "prepareLaunch() { throw new Error('MCP configuration failed'); }"
    : `prepareLaunch() {
        return {
          env: { OPENCODE_TEST_MANAGED_CONFIG_DIR: '/tmp/pi-hc-external-managed' },
          notes: ['external MCP: disabled (2 servers; set EXTERNAL_MCP=on to opt out)'],
        };
      }`;
  writeFileSync(path, `module.exports = {
  id: 'test-harness-plugin',
  harnesses: [
    {
      id: 'codefree-o',
      name: 'CodeFree-O',
      run: ['codefree-o', '--no-open'],
      ready: { type: 'osc-idle', app: 'codefree-o' },
      model: { flag: '-m' },
      ${prepareLaunch},
    },
    { id: 'claude', name: 'Claude Code', run: ['claude'] },
  ],
};`, 'utf8');
  return path;
}

test('subagent spawn external harness: launches plugin harness with model flag, prepare env/notes, hc prompt and history', async (t) => {
  const { home, repo, base } = setup(t);
  const pluginPath = writeHarnessPlugin(home);
  const runCalls: Array<Parameters<CoreClientLike['run']>[0]> = [];
  const sendCalls: Array<{ target: string; text: string }> = [];
  let current = terminalInfo({ id: 't2', parent: 't0', labels: {} });
  const client = fakeCore({
    run: async (opts) => {
      runCalls.push(opts);
      current = terminalInfo({
        id: 't2', parent: 't0', state: 'live', status: 'idle', statusApp: 'codefree-o', labels: { ...opts.labels },
      });
      return current;
    },
    getTerminal: async (id) => (id === 't2' ? current : null),
    send: async (target, text) => { sendCalls.push({ target, text }); },
    watchChildren: () => fakeWatch({ connected: false }),
  });
  const pi = fakePi();
  pi.settings['pi-hc'] = {
    subagent: {
      harnesses: {
        'codefree-o': { models: ['codefree/a', 'codefree/b'] },
      },
    },
  };
  registerSubagentTool(pi as never, {
    client,
    env: base,
    extPath: '/ext.ts',
    getSessionId: () => 'master-session-id',
    readinessTimeoutMs: 500,
    harnessEnv: { PI_HC_HARNESS_PLUGINS: pluginPath },
  });

  const result = await execute(pi, {
    action: 'spawn',
    harness: 'codefree-o',
    description: 'codefree task',
    prompt: 'build the thing',
    model: 'codefree/b',
  }, { cwd: repo });

  assert.equal(runCalls.length, 1);
  const run = runCalls[0]!;
  assert.deepEqual(run.argv, ['codefree-o', '--no-open', '-m', 'codefree/b']);
  assert.equal(run.labels?.['pihc.harness'], 'codefree-o');
  assert.equal(run.labels?.['pihc.task'], 'codefree task');
  assert.equal(run.env?.PI_HC_SUBAGENT, undefined, 'Pi worker env is not injected into external harnesses');
  assert.equal(run.env?.PI_HC_DELEGATION, undefined);
  assert.equal(run.env?.PI_HC_CONTEXT_WINDOW, undefined);
  assert.equal(run.env?.OPENCODE_TEST_MANAGED_CONFIG_DIR, '/tmp/pi-hc-external-managed');

  assert.equal(sendCalls.length, 1);
  assert.equal(sendCalls[0]!.target, 't2');
  assert.match(sendCalls[0]!.text, /\[pi-hc\] You are running as the external agent harness "CodeFree-O" \(codefree-o\)/);
  assert.match(sendCalls[0]!.text, /launched by a Pi parent agent at t0/);
  assert.match(sendCalls[0]!.text, /hc send t0 "<message>"/);
  assert.match(sendCalls[0]!.text, /build the thing$/);

  assert.equal(result.details.harness, 'codefree-o');
  assert.equal(result.details.model, 'codefree/b');
  assert.equal(result.details.sessionFile, null);
  assert.equal(result.details.thinking, null);
  assert.equal(result.details.contextWindow, null);
  assert.equal(result.details.maxTurns, null);
  assert.equal(result.details.maxSteps, null);
  assertStructured(pi.tools.get('hc_agent')!, result);
  assert.match(result.content[0]!.text, /external harness CodeFree-O \(codefree-o\)/);
  assert.match(result.content[0]!.text, /harness codefree-o \(second-class\)/);
  assert.match(result.content[0]!.text, /external MCP: disabled \(2 servers; set EXTERNAL_MCP=on to opt out\)/);

  const history = readHistory(preferredHistoryFile(home.path, repo));
  assert.equal(history.length, 1);
  assert.equal(history[0]!.harness, 'codefree-o');
  assert.equal(history[0]!.model, 'codefree/b');
  assert.equal(history[0]!.sessionFile, null);
  assert.deepEqual(history[0]!.launchCommand, ['codefree-o', '--no-open', '-m', 'codefree/b']);

  // Omitted model defaults to the first allowlisted model.
  const second = await execute(pi, {
    action: 'spawn', harness: 'codefree-o', description: 'default model', prompt: 'again',
  }, { cwd: repo });
  assert.equal(runCalls.length, 2);
  assert.deepEqual(runCalls[1]!.argv, ['codefree-o', '--no-open', '-m', 'codefree/a']);
  assert.equal(second.details.model, 'codefree/a');
});

test('subagent spawn external harness: optional policy, rejected Pi-only options and unsupported model harnesses', async (t) => {
  const { home, repo, base } = setup(t);
  const pluginPath = writeHarnessPlugin(home);
  const runCalls: Array<Parameters<CoreClientLike['run']>[0]> = [];
  const sendCalls: string[] = [];
  let sequence = 0;
  const client = fakeCore({
    run: async (opts) => {
      sequence += 1;
      runCalls.push(opts);
      return terminalInfo({ id: `t${sequence + 1}`, parent: 't0', state: 'live', status: 'idle', statusApp: 'codefree-o', labels: { ...opts.labels } });
    },
    getTerminal: async (id) => terminalInfo({ id, parent: 't0', state: 'live', status: 'idle', statusApp: 'codefree-o', labels: {} }),
    send: async (_target, text) => { sendCalls.push(text); },
    watchChildren: () => fakeWatch({ connected: false }),
  });
  const pi = fakePi();
  registerSubagentTool(pi as never, {
    client,
    env: base,
    extPath: '/ext.ts',
    getSessionId: () => 'master',
    readinessTimeoutMs: 500,
    harnessEnv: { PI_HC_HARNESS_PLUGINS: pluginPath },
  });

  // No subagent policy at all is valid for an external harness with no model selection.
  const unconfigured = await execute(pi, {
    action: 'spawn', harness: 'codefree-o', description: 'default', prompt: 'run default',
  }, { cwd: repo });
  assert.deepEqual(runCalls[0]!.argv, ['codefree-o', '--no-open']);
  assert.equal(runCalls[0]!.env?.OPENCODE_TEST_MANAGED_CONFIG_DIR, '/tmp/pi-hc-external-managed');
  assert.equal(unconfigured.details.model, null);
  assert.match(sendCalls[0]!, /run default$/);
  assert.match(unconfigured.content[0]!.text, /external MCP: disabled/);

  // Explicit model is rejected when no allowlist is configured.
  await assert.rejects(
    execute(pi, { action: 'spawn', harness: 'codefree-o', description: 'x', prompt: 'p', model: 'codefree/a' }, { cwd: repo }),
    /model "codefree\/a" is not allowed by pi-hc\.subagent\.harnesses\.codefree-o policy; configure models under pi-hc\.subagent\.harnesses\.codefree-o\.models/,
  );
  assert.equal(runCalls.length, 1, 'rejected model selection never creates a terminal');

  // Configure an allowlist, reject unlisted model, then reject Pi-only options before any spawn.
  pi.settings['pi-hc'] = {
    subagent: {
      harnesses: {
        'codefree-o': { models: ['codefree/a'] },
        claude: { models: ['claude/x'] },
      },
    },
  };
  await assert.rejects(
    execute(pi, { action: 'spawn', harness: 'codefree-o', description: 'x', prompt: 'p', model: 'codefree/b' }, { cwd: repo }),
    /model "codefree\/b" is not allowed by pi-hc\.subagent\.harnesses\.codefree-o policy; allowed models: codefree\/a/,
  );
  const rejects: Array<[Record<string, unknown>, RegExp]> = [
    [{ harness: 'codefree-o', thinking: 'high' }, /`thinking` is only supported for the pi harness/],
    [{ harness: 'codefree-o', contextWindow: 1000 }, /`contextWindow` is only supported for the pi harness/],
    [{ harness: 'codefree-o', agent: 'reviewer' }, /`agent` profiles are only supported for the pi harness/],
    [{ harness: 'codefree-o', maxTurns: 2 }, /`maxTurns`\/`maxSteps` are only supported for the pi harness/],
    [{ harness: 'codefree-o', maxSteps: 2 }, /`maxTurns`\/`maxSteps` are only supported for the pi harness/],
    [{ harness: 'codefree-o', sessionFile: join(repo, 's.jsonl') }, /`sessionFile` is only supported for the pi harness/],
    [{ harness: 'missing' }, /unknown harness "missing"/],
    [{ harness: 'codefree-o', model: '' }, /`model` must be a non-empty string/],
    [{ harness: '   ' }, /`harness` must be a non-empty string/],
  ];
  for (const [params, pattern] of rejects) {
    await assert.rejects(
      execute(pi, { action: 'spawn', description: 'bad', prompt: 'p', ...params }, { cwd: repo }),
      pattern,
      JSON.stringify(params),
    );
  }
  assert.equal(runCalls.length, 1, 'invalid external options never create a terminal');

  // A non model-capable harness launches its plugin run unchanged, and configured models are rejected.
  pi.settings['pi-hc'] = { subagent: { harnesses: {} } };
  const claude = await execute(pi, {
    action: 'spawn', harness: 'claude', description: 'claude task', prompt: 'work',
  }, { cwd: repo });
  assert.deepEqual(runCalls[1]!.argv, ['claude']);
  assert.equal(claude.details.harness, 'claude');
  assert.equal(claude.details.model, null);

  pi.settings['pi-hc'] = { subagent: { harnesses: { claude: { models: ['claude/x'] } } } };
  await assert.rejects(
    execute(pi, { action: 'spawn', harness: 'claude', description: 'x', prompt: 'p' }, { cwd: repo }),
    /harnesses\.claude\.models is configured but harness "claude" does not support model selection/,
  );
  await assert.rejects(
    execute(pi, { action: 'spawn', harness: 'claude', description: 'x', prompt: 'p', model: 'claude/x' }, { cwd: repo }),
    /harness "claude" does not support model selection/,
  );
  assert.equal(runCalls.length, 2, 'unsupported model harness errors never create a terminal');
});

test('subagent external harness: fork, resume and renew are refused explicitly', async (t) => {
  const { home, repo, base } = setup(t);
  const pluginPath = writeHarnessPlugin(home);
  const source = join(repo, 'source.jsonl');
  writeFileSync(source, '{"type":"session","id":"source"}\n');
  let runs = 0;
  const client = fakeCore({
    run: async () => { runs += 1; return terminalInfo({ id: 't2', parent: 't0', state: 'live', status: 'idle', labels: {} }); },
    getTerminal: async () => terminalInfo({ id: 't2', parent: 't0', state: 'live', status: 'idle', labels: {} }),
    send: async () => ({ turn: 1, status: 'submitted', started: true }),
    watchChildren: () => fakeWatch({ connected: false }),
  });
  const pi = fakePi();
  const runtime = registerSubagentTool(pi as never, {
    client,
    env: base,
    extPath: '/ext.ts',
    getSessionId: () => 'master',
    readinessTimeoutMs: 500,
    harnessEnv: { PI_HC_HARNESS_PLUGINS: pluginPath },
  });

  await assert.rejects(
    execute(pi, { action: 'fork', harness: 'codefree-o', description: 'fork external', prompt: 'p', sessionFile: source }, { cwd: repo }),
    /`fork` is only supported for the pi harness|`sessionFile` is only supported for the pi harness/,
  );
  assert.equal(runs, 0, 'external fork never creates a terminal');

  appendHistory(preferredHistoryFile(home.path, repo), {
    taskId: 'task-external',
    kind: 'task',
    paneId: 'old-pane',
    tabId: '',
    workspaceId: '',
    cwd: repo,
    description: 'external old task',
    harness: 'codefree-o',
    sessionFile: null,
    launchCommand: ['codefree-o'],
    status: 'running',
    createdAt: 1,
  });
  await assert.rejects(
    execute(pi, { action: 'resume', taskId: 'task-external' }, { cwd: repo }),
    /uses external harness "codefree-o" and cannot be resumed/,
  );
  await assert.rejects(
    runtime.renewChild(terminalInfo({ id: 'old-pane', parent: 't0', state: 'live' }), 'next', {}, { cwd: repo }),
    /uses external harness "codefree-o" and cannot be renewed/,
  );
  assert.equal(runs, 0, 'external resume/renew never creates a terminal');

  // A legacy history row without `harness` still behaves as Pi, as before.
  appendHistory(preferredHistoryFile(home.path, repo), {
    taskId: 'task-legacy',
    kind: 'task',
    paneId: 'legacy-pane',
    tabId: '',
    workspaceId: '',
    cwd: repo,
    description: 'legacy task',
    sessionFile: null,
    launchCommand: [],
    status: 'running',
    createdAt: 1,
  });
  await assert.rejects(
    execute(pi, { action: 'resume', taskId: 'task-legacy' }, { cwd: repo }),
    /not configured.*pi-hc\.subagent/s,
  );
});

test('subagent spawn external harness: prepareLaunch failure blocks spawn before any terminal', async (t) => {
  const { home, repo, base } = setup(t);
  const pluginPath = writeHarnessPlugin(home, 'failing-prepare');
  const runCalls: Array<Parameters<CoreClientLike['run']>[0]> = [];
  const client = fakeCore({
    run: async (opts) => {
      runCalls.push(opts);
      return terminalInfo({ id: 't2', parent: 't0', state: 'live', status: 'idle', labels: { ...opts.labels } });
    },
    watchChildren: () => fakeWatch({ connected: false }),
  });
  const pi = fakePi();
  registerSubagentTool(pi as never, {
    client,
    env: base,
    extPath: '/ext.ts',
    getSessionId: () => 'master',
    readinessTimeoutMs: 500,
    harnessEnv: { PI_HC_HARNESS_PLUGINS: pluginPath },
  });
  await assert.rejects(
    execute(pi, { action: 'spawn', harness: 'codefree-o', description: 'mcp fail', prompt: 'p' }, { cwd: repo }),
    /prepareLaunch failed for "codefree-o": MCP configuration failed/,
  );
  assert.equal(runCalls.length, 0, 'prepareLaunch failure never creates a terminal');
});
