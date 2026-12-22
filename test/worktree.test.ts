/** Git worktree planning/IDs/settings plus a real git create/open/rollback flow. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  createWorktreeManager,
  defaultWorktreeBranch,
  findHerdrSpaceForCheckout,
  freshHerdrId,
  gitChildEnv,
  parseWorktreeDirectorySetting,
  parseWorktreeList,
  parseWorktreeParams,
  pathWithinCheckout,
  planWorktreePlacement,
  readHerdrWorktreeRoot,
  resolveWorktreeDirectory,
  runGit,
  worktreePathSlug,
} from '../src/worktree.ts';
import { fakeCore, terminalInfo, withCleanup } from './test-utils.ts';

test('worktree: default branch, checkout slug, and param validation', () => {
  assert.equal(defaultWorktreeBranch('fix bug', '12345678-abcd-ef00'), 'pihc/fix-bug-12345678');
  assert.equal(defaultWorktreeBranch('修复登录', 'task-id-99'), 'pihc/task-taskid99');
  assert.equal(worktreePathSlug('feature/foo'), 'feature-foo');
  assert.equal(worktreePathSlug('修复/登录'), '修复-登录');
  const symbolSlug = worktreePathSlug('✨✨');
  assert.match(symbolSlug, /^branch-[0-9a-f]{8}$/);
  assert.equal(worktreePathSlug('✨✨'), symbolSlug, 'symbol-only branches get a stable hash slug');
  assert.notEqual(worktreePathSlug('✨'), symbolSlug);

  assert.deepEqual(parseWorktreeParams({}, { description: 'd', taskId: 't' }), { ok: true, request: null });
  assert.equal(parseWorktreeParams({ worktree: 'create' }, { description: 'd', taskId: 't' }).ok, true);
  const create = parseWorktreeParams({
    worktree: 'create', worktree_branch: ' feat/x ', worktree_base: 'main', worktree_path: ' ../wt ',
  }, { description: 'd', taskId: 't' });
  assert.equal(create.ok, true);
  if (create.ok) assert.equal(create.request?.branch, 'feat/x');
  if (create.ok) assert.equal(create.request?.base, 'main');
  if (create.ok) assert.equal(create.request?.path, '../wt');

  const openPath = parseWorktreeParams({ worktree: 'open', worktree_path: '/wt' }, { description: 'd', taskId: 't' });
  assert.equal(openPath.ok, true);
  if (openPath.ok) assert.equal(openPath.request?.path, '/wt');
  const openBranch = parseWorktreeParams({ worktree: 'open', worktree_branch: 'feat/x' }, { description: 'd', taskId: 't' });
  assert.equal(openBranch.ok, true);
  if (openBranch.ok) assert.equal(openBranch.request?.branch, 'feat/x');

  for (const params of [
    { worktree: 'delete' },
    { worktree: true },
    { worktree: 'open' },
    { worktree: 'open', worktree_path: '/a', worktree_branch: 'b' },
    { worktree: 'open', worktree_branch: 'b', worktree_base: 'main' },
    { worktree: 'create', worktree_branch: '   ' },
    { worktree_path: '/a' },
    { worktree_branch: 3 },
  ]) {
    const result = parseWorktreeParams(params as Record<string, unknown>, { description: 'd', taskId: 't' });
    assert.equal(result.ok, false, JSON.stringify(params));
  }
});

test('worktree: Herdr app worktrees.directory settings path and validation', async () => {
  assert.equal(pathWithinCheckout('/repo/wt', '/repo'), true);
  assert.equal(pathWithinCheckout('/repo', '/repo'), true);
  assert.equal(pathWithinCheckout('/repo-other', '/repo'), false);
  assert.equal(pathWithinCheckout('C:\\Repo\\WT', 'c:/repo', 'win32'), true);
  assert.equal(pathWithinCheckout('/Repo/wt', '/repo', 'linux'), false, 'Linux keeps path casing');
  assert.equal(resolveWorktreeDirectory('~/Developer/worktrees', '/Users/me'), '/Users/me/Developer/worktrees');
  assert.equal(resolveWorktreeDirectory('/tmp/a///', '/Users/me'), '/tmp/a');
  assert.throws(() => resolveWorktreeDirectory('relative/wt', '/Users/me'), /absolute path|start with/);
  assert.throws(() => resolveWorktreeDirectory('', '/Users/me'), /non-empty/);
  assert.equal(parseWorktreeDirectorySetting(null), null);
  assert.equal(parseWorktreeDirectorySetting('{}'), null);
  assert.equal(parseWorktreeDirectorySetting('null'), null);
  assert.equal(parseWorktreeDirectorySetting('{"worktrees":{"directory":"~/wt"}}'), '~/wt');
  assert.throws(() => parseWorktreeDirectorySetting('{bad json'), /JSON/);
  assert.throws(() => parseWorktreeDirectorySetting('{"worktrees":{"directory":42}}'), /non-empty path/);

  await withCleanup(async (cleanup) => {
    const appHome = cleanup.tempDir('wt-app');
    const env = { HERDR_APP_HOME: appHome.path, HOME: appHome.path };
    const expectedRoot = join(appHome.path, '.herdr', 'worktrees').replace(/\\/g, '/');
    assert.equal(await readHerdrWorktreeRoot({ env, home: appHome.path }), expectedRoot);
    const custom = join(appHome.path, 'custom-worktrees');
    writeFileSync(join(appHome.path, 'settings.json'), JSON.stringify({ worktrees: { directory: custom } }));
    assert.equal(await readHerdrWorktreeRoot({ env, home: appHome.path }), custom.replace(/\\/g, '/'));
    writeFileSync(join(appHome.path, 'settings.json'), '{"worktrees":{"directory":"relative"}}');
    await assert.rejects(readHerdrWorktreeRoot({ env, home: appHome.path }), /absolute path|start with/);
    writeFileSync(join(appHome.path, 'settings.json'), '{bad json');
    await assert.rejects(readHerdrWorktreeRoot({ env, home: appHome.path }), /invalid .*settings\.json.*JSON/i);
  })();
});

test('worktree: porcelain parser skips bare/prunable checkouts and keeps branches', () => {
  const entries = parseWorktreeList([
    'worktree /repo',
    'HEAD 111',
    'branch refs/heads/main',
    '',
    'worktree /repo-wt',
    'HEAD 222',
    'branch refs/heads/feat/x',
    '',
    'worktree /detached',
    'HEAD 333',
    'detached',
    '',
    'worktree /gone',
    'HEAD 444',
    'branch refs/heads/gone',
    'prunable gitdir file points to non-existent location',
    '',
    'worktree /bare',
    'bare',
    '',
  ].join('\n'));
  assert.deepEqual(entries.map((entry) => ({ path: entry.path, branch: entry.branch, main: entry.main })), [
    { path: '/repo', branch: 'main', main: true },
    { path: '/repo-wt', branch: 'feat/x', main: false },
    { path: '/detached', branch: null, main: false },
  ]);
});

test('worktree: Herdr space reuse and fresh ids', async () => {
  assert.match(freshHerdrId('sp'), /^sp[0-9a-f]{32}$/);
  assert.match(freshHerdrId('tb'), /^tb[0-9a-f]{32}$/);
  assert.notEqual(freshHerdrId('tb'), freshHerdrId('tb'));

  const terminals = [
    terminalInfo({ id: 't1', state: 'live', cwd: '/checkout/sub', labels: { 'herdr.space': 'sp-nested' } }),
    terminalInfo({ id: 't2', state: 'finished', cwd: '/checkout', labels: { 'herdr.space': 'sp-finished' } }),
    terminalInfo({ id: 'other/t3', state: 'live', cwd: '/checkout', labels: { 'herdr.space': 'sp-remote' } }),
    terminalInfo({ id: 't4', state: 'live', cwd: '/checkout', labels: {} }),
    terminalInfo({ id: 't5', state: 'live', cwd: '/checkout', labels: { 'herdr.space': 'sp-exact' } }),
  ];
  assert.equal(findHerdrSpaceForCheckout(terminals, '/checkout'), 'sp-exact', 'exact checkout cwd wins over nested');
  assert.equal(findHerdrSpaceForCheckout(terminals.slice(0, 1), '/checkout'), 'sp-nested');
  assert.equal(findHerdrSpaceForCheckout([], '/checkout'), null);

  const existing = await planWorktreePlacement(fakeCore({ listTerminals: async () => terminals }), {
    mode: 'open', path: '/checkout',
  });
  assert.equal(existing.space, 'sp-exact');
  assert.equal(existing.reused, true);
  assert.match(existing.tab, /^tb[0-9a-f]{32}$/);

  const freshOpen = await planWorktreePlacement(fakeCore({ listTerminals: async () => [] }), {
    mode: 'open', path: '/checkout',
  });
  assert.equal(freshOpen.reused, false);
  assert.match(freshOpen.space, /^sp[0-9a-f]{32}$/);
  const freshCreate = await planWorktreePlacement(fakeCore({ listTerminals: async () => terminals }), {
    mode: 'create', path: '/checkout',
  });
  assert.equal(freshCreate.reused, false);
  assert.notEqual(freshCreate.space, 'sp-exact', 'create always gets a fresh workspace');
});

test('worktree manager: git failures are returned before any checkout is created', async () => {
  const manager = createWorktreeManager({
    runGit: async () => ({ ok: false, code: 128, stdout: '', stderr: 'fatal: not a git repository\n' }),
  });
  const result = await manager.prepare('/not-a-repo', {
    mode: 'create', branch: null, base: null, path: null, description: 'x', taskId: 't',
  });
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /not inside a git worktree.*not a git repository/);
});

async function gitOk(cwd: string, args: readonly string[]): Promise<string> {
  const result = await runGit(cwd, args);
  assert.equal(result.ok, true, `git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  return result.stdout.trim();
}

test('runGit strips inherited git hook env vars before running in a temp repo', async () => withCleanup(async (cleanup) => {
  const repo = cleanup.tempDir('wt-env').path;
  await gitOk(repo, ['init', '-q']);
  writeFileSync(join(repo, 'README.md'), 'hello\n');
  const previous = process.env.GIT_INDEX_FILE;
  process.env.GIT_INDEX_FILE = join(repo, '.git', 'missing-index');
  try {
    const added = await runGit(repo, ['add', 'README.md']);
    assert.equal(added.ok, true, added.stderr);
    assert.match(gitChildEnv({ ...process.env, GIT_DIR: '/bad', KEEP_ME: 'yes' }).KEEP_ME ?? '', /yes/);
    assert.equal(gitChildEnv({ GIT_DIR: '/bad', GIT_INDEX_FILE: '/bad/index' }).GIT_DIR, undefined);
  } finally {
    if (previous === undefined) delete process.env.GIT_INDEX_FILE;
    else process.env.GIT_INDEX_FILE = previous;
  }
})());

test('worktree manager with real git: create/open/reuse branch/rollback', async (t) => withCleanup(async (cleanup) => {
  const probe = await runGit(process.cwd(), ['--version']);
  if (!probe.ok) {
    t.skip('git is not installed');
    return;
  }
  const repoDir = cleanup.tempDir('wt-repo');
  const repo = repoDir.path;
  await gitOk(repo, ['init', '-q']);
  await gitOk(repo, ['config', 'user.email', 'test@example.com']);
  await gitOk(repo, ['config', 'user.name', 'Pi HC Test']);
  writeFileSync(join(repo, 'README.md'), 'hello\n');
  await gitOk(repo, ['add', 'README.md']);
  await gitOk(repo, ['commit', '-q', '-m', 'init']);
  const canonicalRepo = await realpath(repo);

  const homeDir = cleanup.tempDir('wt-home');
  const home = homeDir.path;
  const appHome = join(home, 'herdr-app');
  const worktreeRoot = join(home, 'checkouts');
  mkdirSync(appHome, { recursive: true });
  writeFileSync(join(appHome, 'settings.json'), JSON.stringify({ worktrees: { directory: worktreeRoot } }));
  const manager = createWorktreeManager({
    env: { HERDR_APP_HOME: appHome, HOME: home },
    home,
  });

  const description = 'feature test';
  const taskId = 'task-1234-abcd';
  const branch = defaultWorktreeBranch(description, taskId);
  const created = await manager.prepare(repo, {
    mode: 'create', branch: null, base: null, path: null, description, taskId,
  });
  assert.equal(created.ok, true, created.error);
  const wt = created.worktree;
  assert.ok(wt);
  const expectedPath = await realpath(join(worktreeRoot, basename(canonicalRepo), worktreePathSlug(branch)));
  assert.equal(wt.path, expectedPath);
  assert.equal(wt.branch, branch);
  assert.equal(wt.created, true);
  assert.equal(wt.newBranch, true);
  assert.equal(wt.mode, 'create');
  assert.equal(existsSync(join(wt.path, 'README.md')), true);
  await gitOk(wt.path, ['rev-parse', '--abbrev-ref', 'HEAD']);
  assert.equal((await gitOk(wt.path, ['rev-parse', '--abbrev-ref', 'HEAD'])), branch);

  const openedByBranch = await manager.prepare(repo, {
    mode: 'open', branch, base: null, path: null, description, taskId,
  });
  assert.equal(openedByBranch.ok, true, openedByBranch.error);
  assert.equal(openedByBranch.worktree?.path, wt.path);
  assert.equal(openedByBranch.worktree?.branch, branch);
  assert.equal(openedByBranch.worktree?.created, false);

  const openedByPath = await manager.prepare(repo, {
    mode: 'open', branch: null, base: null, path: wt.path, description, taskId,
  });
  assert.equal(openedByPath.ok, true, openedByPath.error);
  assert.equal(openedByPath.worktree?.path, wt.path);

  const unknownPath = await manager.prepare(repo, {
    mode: 'open', branch: null, base: null, path: join(home, 'nope'), description, taskId,
  });
  assert.equal(unknownPath.ok, false);
  assert.match(unknownPath.error ?? '', /no git worktree of this repo at .*available:/);

  const unknownBranch = await manager.prepare(repo, {
    mode: 'open', branch: 'no/such-branch', base: null, path: null, description, taskId,
  });
  assert.equal(unknownBranch.ok, false);
  assert.match(unknownBranch.error ?? '', /no worktree of this repo has branch "no\/such-branch"/);

  const conflictPath = await manager.prepare(repo, {
    mode: 'create', branch: 'another/new', base: null, path: wt.path, description, taskId,
  });
  assert.equal(conflictPath.ok, false);
  assert.match(conflictPath.error ?? '', /worktree path already exists.*worktree: "open"/);

  const nestedPath = await manager.prepare(repo, {
    mode: 'create', branch: 'nested/check', base: null, path: join(canonicalRepo, 'inside-repo'), description, taskId,
  });
  assert.equal(nestedPath.ok, false);
  assert.match(nestedPath.error ?? '', /worktree path must be outside existing checkouts.*inside/i);
  const nestedBranch = await runGit(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/nested/check']);
  assert.equal(nestedBranch.code, 1, 'rejected nested path creates no branch');
  assert.equal(existsSync(join(canonicalRepo, 'inside-repo')), false, 'rejected nested path creates no directory');

  const badBranch = await manager.prepare(repo, {
    mode: 'create', branch: '-bad', base: null, path: join(home, 'bad'), description, taskId,
  });
  assert.equal(badBranch.ok, false);
  assert.match(badBranch.error ?? '', /invalid worktree branch/);

  const occupiedDir = join(home, 'occupied-dir');
  mkdirSync(occupiedDir, { recursive: true });
  writeFileSync(join(occupiedDir, 'keep.txt'), 'keep\n');
  const addFailed = await manager.prepare(repo, {
    mode: 'create', branch: 'blocked/add', base: null, path: occupiedDir, description, taskId,
  });
  assert.equal(addFailed.ok, false);
  assert.match(addFailed.error ?? '', /git worktree add failed/);
  const blockedBranch = await runGit(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/blocked/add']);
  assert.equal(blockedBranch.code, 1, 'a failed add does not leave its new branch behind');
  assert.equal(existsSync(join(occupiedDir, 'keep.txt')), true, 'failed add leaves pre-existing files alone');

  const badBase = await manager.prepare(repo, {
    mode: 'create', branch: 'new-bad-base', base: 'refs/nope', path: join(home, 'bad-base'), description, taskId,
  });
  assert.equal(badBase.ok, false);
  assert.match(badBase.error ?? '', /worktree base .* is not a commit/);

  // Existing local branch: create checks it out without creating a branch; base is then invalid.
  await gitOk(repo, ['branch', 'existing-branch']);
  const existingBranch = await manager.prepare(repo, {
    mode: 'create', branch: 'existing-branch', base: null, path: join(worktreeRoot, 'existing'), description, taskId,
  });
  assert.equal(existingBranch.ok, true, existingBranch.error);
  assert.equal(existingBranch.worktree?.newBranch, false);
  assert.equal(existingBranch.worktree?.branch, 'existing-branch');
  assert.equal(existsSync(join(existingBranch.worktree!.path, 'README.md')), true);

  const existingWithBase = await manager.prepare(repo, {
    mode: 'create', branch: 'existing-branch', base: 'HEAD', path: join(worktreeRoot, 'existing-2'), description, taskId,
  });
  assert.equal(existingWithBase.ok, false);
  assert.match(existingWithBase.error ?? '', /applies only to a new branch/);

  // Rollback removes a newly created checkout and branch, but leaves a pre-existing branch intact.
  writeFileSync(join(wt.path, 'worker-dirty.txt'), 'failed bootstrap wrote this\n');
  await gitOk(wt.path, ['add', 'worker-dirty.txt']);
  const rolledNew = await manager.rollback(wt);
  assert.equal(rolledNew.ok, true, rolledNew.error);
  assert.equal(existsSync(wt.path), false);
  const branchGone = await runGit(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
  assert.equal(branchGone.code, 1, 'rollback deletes the branch it created');

  const existingWt = existingBranch.worktree!;
  const rolledExisting = await manager.rollback(existingWt);
  assert.equal(rolledExisting.ok, true, rolledExisting.error);
  assert.equal(existsSync(existingWt.path), false);
  const branchKept = await runGit(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/existing-branch']);
  assert.equal(branchKept.code, 0, 'rollback keeps a branch that existed before create');
})());
