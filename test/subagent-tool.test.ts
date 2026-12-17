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
import { TempHome, fakeCore, fakePi, fakeWatch, terminalInfo, type FakePi } from './test-utils.ts';

interface ToolResult { content: Array<{ text: string }>; details: Record<string, unknown> }
const execute = (pi: FakePi, params: Record<string, unknown>, ctx: unknown = { cwd: '/repo' }) =>
  pi.tools.get('subagent')!.execute!('tc', params, undefined, undefined, ctx) as Promise<ToolResult>;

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
  assert.deepEqual(run.labels, { 'pihc.agent': '1', 'pihc.task': 'fix bug' });
  assert.deepEqual(sendCalls, [{ target: 't2', text: 'do the thing' }], 'prompt goes through terminal.send, not a pipe');
  assert.equal(result.details.paneId, 't2');
  assert.equal(result.details.slug, 'fix-bug');
  const history = readHistory(preferredHistoryFile(home.path, repo));
  assert.equal(history.length, 1);
  assert.equal(history[0]!.description, 'fix bug');
  assert.equal(history[0]!.sessionFile, sessionFile);
  assert.equal(history[0]!.status, 'running');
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
    execute(pi, { action: 'spawn', description: 'x', prompt: 'p', agent: 'reviewer', effort: 'max' }, { cwd: repo }),
    /Effort "max" is not allowed for agent "reviewer"/,
  );
  assert.equal(runCalls.length, 0, 'failed validation never creates a terminal');

  const result = await execute(pi, { action: 'spawn', description: 'review pr', prompt: 'review it', agent: 'reviewer' }, { cwd: repo });
  assert.equal(runCalls.length, 1);
  const argv = runCalls[0]!.argv!;
  const profileIndex = argv.indexOf(`--${AGENT_PROFILE_FLAG}`);
  assert.ok(profileIndex >= 0);
  const launch = JSON.parse(argv[profileIndex + 1]!) as { depth: number; filePath: string; digest: string };
  assert.equal(launch.depth, 1);
  assert.equal(launch.filePath, profileFile);
  assert.match(launch.digest, /^[a-f0-9]{64}$/);
  assert.equal(argv.includes('--no-context-files'), true);
  assert.equal(argv[argv.indexOf('--tools') + 1], 'read,grep,agents');
  assert.match(result.content[0]!.text, /Agent: reviewer — Review changes\./);
  const history = readHistory(preferredHistoryFile(home.path, repo));
  assert.deepEqual(history.at(-1)!.agentProfile, launch);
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
  assert.equal(runCalls.length, 1);
  const argv = runCalls[0]!.argv!;
  assert.equal(argv[argv.indexOf('--session') + 1], sessionFile);
  assert.deepEqual(JSON.parse(argv[argv.indexOf(`--${AGENT_PROFILE_FLAG}`) + 1]!), plan.launch);
  assert.equal(argv.includes('--no-context-files'), true);
  assert.equal(argv[argv.indexOf('--tools') + 1], 'read,grep,agents');
  const rows = readHistory(historyFile);
  assert.equal(rows.at(-1)!.paneId, 't7');
  assert.equal(rows.at(-1)!.revivedFrom, 'old-pane');

  // An existing live pane for that session is reused rather than spawning a competing process.
  existing = [terminalInfo({ id: 't9', parent: 't0', labels: { [AGENT_LABEL_KEY]: '1', 'pihc.session': sessionFile } })];
  const reused = await execute(pi, { action: 'resume', taskId: 'task-1234' }, { cwd: repo });
  assert.equal(reused.details.paneId, 't9');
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
