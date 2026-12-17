/** Lean subagent tool: hc terminal launch, PTY prompt send, profile args, cleanup and resume. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadAgentDefinitions, parseAgentProfile } from '@johnnywu/pi-agent-profiles';
import { AGENT_PROFILE_FLAG, planChildProfile } from '../src/agent-profiles.ts';
import type { CoreClientLike, TerminalInfo } from '../src/core-client.ts';
import { appendHistory, preferredHistoryFile, readHistory } from '../src/history-store.ts';
import { registerSubagentTool } from '../src/subagent-tool.ts';
import {
  SESSION_FILE_LABEL_KEY,
  SESSION_ID_LABEL_KEY,
} from '../src/transcript-core.ts';
import { TempHome, assertStructured, fakeCore, fakePi, fakeWatch, terminalInfo, type FakePi } from './test-utils.ts';

interface ToolResult { content: Array<{ text: string }>; details: Record<string, unknown> }
const execute = (pi: FakePi, params: Record<string, unknown>, ctx: unknown = { cwd: '/repo' }) =>
  pi.tools.get('hc_agent')!.execute!('tc', params, undefined, undefined, ctx) as Promise<ToolResult>;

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
  const pi = fakePi();
  registerSubagentTool(pi as never, {
    client,
    env: base,
    extPath: '/ext.ts',
    getSessionId: () => 'master-session-id',
    readinessTimeoutMs: 500,
  });
  const result = await execute(pi, { action: 'spawn', description: 'fix bug', prompt: 'do the thing' }, {
    cwd: repo,
    model: { provider: 'magpie', id: 'model-x' },
    thinkingLevel: 'high',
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
    'pihc.agent': '1', 'pihc.depth': '1', 'pihc.max-depth': '2', 'pihc.task': 'fix bug',
  });
  assert.deepEqual(sendCalls, [{ target: 't2', text: 'do the thing' }], 'prompt goes through terminal.send, not a pipe');
  assert.equal(result.details.paneId, 't2');
  assert.equal(result.details.slug, 'fix-bug');
  assertStructured(pi.tools.get('hc_agent')!, result);
  assert.equal(run.argv![run.argv!.indexOf('--thinking') + 1], 'high', 'omitted thinking inherits the parent level');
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
  const pi = fakePi();
  registerSubagentTool(pi as never, {
    client,
    env: base,
    extPath: '/ext.ts',
    getSessionId: () => 'master-id',
    readinessTimeoutMs: 500,
  });
  for (const bad of [0, -1, 1.5, 'abc']) {
    await assert.rejects(
      execute(pi, { action: 'spawn', description: 'bad ctx', prompt: 'p', contextWindow: bad }, { cwd: repo }),
      /contextWindow` must be a positive integer/,
    );
  }
  assert.equal(runCalls.length, 0, 'invalid contextWindow never creates a terminal');

  const result = await execute(pi, { action: 'spawn', description: 'ctx task', prompt: 'go', contextWindow: 200_000 }, {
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
  assert.equal(resumed.details.contextWindow, 200_000);
  assertStructured(pi.tools.get('hc_agent')!, resumed);
  assert.equal(readHistory(preferredHistoryFile(home.path, repo)).at(-1)!.contextWindow, 200_000);
});

test('subagent spawn: model :level suffix is the only thinking override, validated, passed and restored on fresh resume', async (t) => {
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
  const pi = fakePi();
  registerSubagentTool(pi as never, {
    client,
    env: base,
    extPath: '/ext.ts',
    getSessionId: () => 'master-id',
    readinessTimeoutMs: 500,
  });
  const tool = pi.tools.get('hc_agent')!;
  const properties = (tool.parameters as { properties?: Record<string, unknown> }).properties ?? {};
  assert.ok(properties.model, 'model remains the thinking override carrier');
  assert.equal('thinking' in properties, false, 'thinking is not a separate tool parameter');
  assert.equal('effort' in properties, false, 'effort is not a separate tool parameter');
  const toolDescription = typeof tool.description === 'string' ? tool.description : '';
  assert.match(toolDescription, /:level suffix/i);
  assert.match(toolDescription, /sibling workers/i);
  assert.match(toolDescription, /siblings cannot read each other/i);
  assert.match(toolDescription, /direct children.*state the route|state the route.*direct children/i);
  assert.ok(tool.promptGuidelines?.some((line) => line.includes(':level suffix')));
  assert.ok(tool.promptGuidelines?.some((line) => /sibling workers/i.test(line) && /direct children/i.test(line)));

  await assert.rejects(
    execute(pi, { action: 'spawn', description: 'bad suffix', prompt: 'p', model: ':ultra' }, { cwd: repo }),
    /Invalid thinking level "ultra"/,
  );
  assert.equal(runCalls.length, 0, 'invalid model suffix never creates a terminal');

  const result = await execute(pi, {
    action: 'spawn',
    description: 'complex task',
    prompt: 'go',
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

  await execute(pi, { action: 'spawn', description: 'bare suffix', prompt: 'go', model: ':minimal' }, {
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
  const pi = fakePi();
  registerSubagentTool(pi as never, {
    client,
    env: base,
    extPath: '/ext.ts',
    getSessionId: () => 'master-id',
    readinessTimeoutMs: 500,
  });
  pi.settings['pi-hc'] = { maxThinking: 'turbo' };
  await assert.rejects(
    execute(pi, { action: 'spawn', description: 'bad config', prompt: 'p', model: 'magpie/model-x:high' }, { cwd: repo }),
    /Invalid pi-hc\.maxThinking/,
  );
  pi.settings['pi-hc'] = { maxThinking: 'high' };
  await assert.rejects(
    execute(pi, { action: 'spawn', description: 'over ceiling', prompt: 'p', model: 'magpie/model-x:xhigh' }, { cwd: repo }),
    /exceeds configured maximum "high"/,
  );
  assert.equal(runCalls.length, 0, 'ceiling violations never create a terminal');

  const allowed = await execute(pi, { action: 'spawn', description: 'at ceiling', prompt: 'go', model: 'magpie/model-x:high' }, {
    cwd: repo,
    sessionManager: { getSessionDir: () => join(home.path, 'sessions') },
  });
  assert.equal(runCalls.length, 1);
  assert.equal(runCalls[0]!.argv![runCalls[0]!.argv!.indexOf('--thinking') + 1], 'high');

  pi.settings['pi-hc'] = { maxThinking: 'medium' };
  await assert.rejects(
    execute(pi, { action: 'resume', taskId: allowed.details.taskId }, { cwd: repo }),
    /exceeds configured maximum "medium"/,
  );
  assert.equal(runCalls.length, 1, 'resume ceiling violation never creates a terminal');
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
  const pi = fakePi();
  registerSubagentTool(pi as never, {
    client,
    env: base,
    extPath: '/ext.ts',
    getSessionId: () => 'master-id',
    readinessTimeoutMs: 500,
  });

  await assert.rejects(
    execute(pi, { action: 'spawn', description: 'x', prompt: 'p', agent: 'missing' }, { cwd: repo }),
    /unknown agent profile "missing"/,
  );
  await assert.rejects(
    execute(pi, { action: 'spawn', description: 'x', prompt: 'p', agent: 'reviewer', model: 'anthropic/claude-sonnet:max' }, { cwd: repo }),
    /Thinking level "max" is not allowed for agent "reviewer"/,
  );
  assert.equal(runCalls.length, 0, 'failed validation never creates a terminal');

  const result = await execute(pi, { action: 'spawn', description: 'review pr', prompt: 'review it', agent: 'reviewer' }, { cwd: repo });
  assert.equal(runCalls.length, 1);
  const argv = runCalls[0]!.argv!;
  assert.equal(argv[argv.indexOf('--thinking') + 1], 'high', 'profile thinking default applies without a model suffix');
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
    model: 'anthropic/claude-sonnet:medium',
  }, { cwd: repo });
  assert.equal(runCalls.length, 2);
  const overrideArgv = runCalls[1]!.argv!;
  assert.equal(overrideArgv[overrideArgv.indexOf('--thinking') + 1], 'medium', 'model suffix overrides the profile thinking default');
  assert.equal(overrideArgv[overrideArgv.indexOf('--model') + 1], 'claude-sonnet');
  assert.equal(override.details.thinking, 'medium');
});

test('subagent spawn: allowedAgents scope restricts the agent argument', async (t) => {
  const { repo, base } = setup(t);
  const runCalls: unknown[] = [];
  const client = fakeCore({
    run: async (opts) => { runCalls.push(opts); return terminalInfo({ id: 't2', parent: 't0', labels: { ...opts.labels } }); },
    getTerminal: async () => fakeChild({}, join(repo, 's.jsonl')),
    watchChildren: () => fakeWatch({ connected: false }),
  });
  const pi = fakePi();
  registerSubagentTool(pi as never, {
    client,
    env: base,
    extPath: '/ext.ts',
    getSessionId: () => 'm',
    getAgentLaunch: () => ({ depth: 0, allowedAgents: ['other'] }),
    readinessTimeoutMs: 500,
  });
  await assert.rejects(
    execute(pi, { action: 'spawn', description: 'x', prompt: 'p', agent: 'reviewer' }, { cwd: repo }),
    /choose an allowed agent: other/,
  );
  await assert.rejects(
    execute(pi, { action: 'spawn', description: 'x', prompt: 'p' }, { cwd: repo }),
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
  const pi = fakePi();
  registerSubagentTool(pi as never, {
    client,
    env: base,
    extPath: '/ext.ts',
    getSessionId: () => 'm',
    readinessTimeoutMs: 20,
  });
  await assert.rejects(
    execute(pi, { action: 'spawn', description: 'stuck', prompt: 'p' }, { cwd: repo }),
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
  const profile = parseAgentProfile(await (await import('node:fs/promises')).readFile(profileFile, 'utf8'), profileFile);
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
    tabName: '',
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
  const pi = fakePi();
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
  const { repo, base } = setup(t);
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
  const pi = fakePi();
  registerSubagentTool(pi as never, {
    client, env: base, extPath: '/ext.ts', getSessionId: () => 'master', getSessionFile: () => source,
    readinessTimeoutMs: 500,
  });
  const result = await execute(pi, {
    action: 'fork', description: 'forked investigation', prompt: 'continue', maxTurns: 4, maxSteps: 9,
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
  const rows = readHistory(preferredHistoryFile(process.env.PI_CODING_AGENT_DIR!, repo));
  assert.equal(rows.at(-1)!.forkedFrom, source);
  await assert.rejects(execute(pi, { action: 'fork', sessionFile: join(repo, 'missing.jsonl') }, { cwd: repo }), /existing Pi session file/);
});

test('subagent list and help return structured content matching outputSchema', async (t) => {
  const { repo, base } = setup(t);
  const self = terminalInfo({ id: 't0', status: 'idle', statusApp: 'pi', labels: { 'pihc.agent': '1', 'pihc.peer': '1' } });
  const child = terminalInfo({ id: 't2', parent: 't0', status: 'idle', statusApp: 'pi', labels: { 'pihc.agent': '1', 'pihc.task': 'inspect' } });
  const client = fakeCore({
    getTerminal: async (id) => (id === 't0' ? self : id === 't2' ? child : null),
    listTerminals: async () => [self, child],
  });
  const pi = fakePi();
  registerSubagentTool(pi as never, { client, env: base, extPath: '/ext.ts', getSessionId: () => 'master' });
  const tool = pi.tools.get('hc_agent')!;

  const list = await execute(pi, { action: 'list' }, { cwd: repo });
  assert.match(list.content[0]!.text, /t2 \[live\/idle\] inspect/);
  assertStructured(tool, list);

  const help = await execute(pi, { action: 'help' }, { cwd: repo });
  assert.match(help.content[0]!.text, /hc_agent manual/);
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
  const atCapacity = fakePi();
  atCapacity.settings['pi-hc'] = { maxActiveSubagents: 1 };
  registerSubagentTool(atCapacity as never, {
    client, env: base, extPath: '/ext.ts', getSessionId: () => 'master', readinessTimeoutMs: 500,
  });
  const allowed = await execute(atCapacity, { action: 'spawn', description: 'x', prompt: 'x' }, { cwd: repo });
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

  const leaf = fakePi();
  registerSubagentTool(leaf as never, {
    client, env: base, extPath: '/ext.ts', getSessionId: () => 'master',
    getAgentLaunch: () => ({ depth: 2, maxDepth: 2 }),
  });
  await assert.rejects(execute(leaf, { action: 'spawn', description: 'x', prompt: 'x' }, { cwd: repo }), /cannot spawn beyond maxDepth/);
  assert.equal(runs, 1);
});
