/**
 * Git worktree planning/creation for `hc_agent` spawn/fork. Pure parsers and path/branch rules
 * live alongside the git runner; the Herdr app manages the checkout because the worker terminal
 * carries `herdr.space`/`herdr.tab` labels pointing at the checkout.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve as resolvePath } from 'node:path';
import type { CoreClientLike, TerminalInfo } from './core-client.ts';
import { slugifyTask } from './subagent-spawn.ts';
import { swallow } from './swallow.ts';

export const WORKTREE_MODES = ['create', 'open'] as const;
export type WorktreeMode = (typeof WORKTREE_MODES)[number];

export const HERDR_DEFAULT_WORKTREE_DIR = '~/.herdr/worktrees';
const GIT_WORKTREE_ADD_TIMEOUT_MS = 600_000;

export interface GitCommandResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
}

export type GitRunner = (cwd: string, args: readonly string[], timeoutMs?: number) => Promise<GitCommandResult>;

export interface WorktreeRequest {
  mode: WorktreeMode;
  branch: string | null;
  base: string | null;
  path: string | null;
  description: string;
  taskId: string;
}

export interface ResolvedWorktree {
  mode: WorktreeMode;
  path: string;
  branch: string | null;
  base: string | null;
  created: boolean;
  /** True when create made the branch; rollback removes it after removing the checkout. */
  newBranch: boolean;
  /** Main checkout of the repository (used as the stable git cwd for rollback). */
  repoRoot: string;
}

export interface WorktreePlacement {
  space: string;
  tab: string;
  reused: boolean;
}

export interface WorktreePrepareResult {
  ok: boolean;
  worktree?: ResolvedWorktree;
  error?: string;
}

export interface WorktreeRollbackResult {
  ok: boolean;
  error?: string;
}

export interface WorktreeManager {
  prepare(masterCwd: string, request: WorktreeRequest): Promise<WorktreePrepareResult>;
  rollback(worktree: ResolvedWorktree): Promise<WorktreeRollbackResult>;
}

export interface WorktreeManagerDeps {
  runGit?: GitRunner;
  env?: NodeJS.ProcessEnv;
  home?: string;
}

/** Repo-selection variables git exports to hooks/child processes; they must not leak into temp checkouts. */
const GIT_REPO_ENV_KEYS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_PREFIX',
  'GIT_NAMESPACE',
  'GIT_SHALLOW_FILE',
  'GIT_GRAFT_FILE',
  'GIT_REPLACE_REF_BASE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_SUPER_PREFIX',
] as const;

export function gitChildEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const cleaned: NodeJS.ProcessEnv = { ...env };
  for (const key of GIT_REPO_ENV_KEYS) delete cleaned[key];
  return cleaned;
}

export function runGit(cwd: string, args: readonly string[], timeoutMs = 30_000): Promise<GitCommandResult> {
  return new Promise((resolve) => {
    execFile(
      'git',
      [...args],
      { cwd, env: gitChildEnv(), timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const err = error as (NodeJS.ErrnoException & { killed?: boolean; signal?: string | null }) | null;
        const out = typeof stdout === 'string' ? stdout : String(stdout ?? '');
        const errText = typeof stderr === 'string' ? stderr : String(stderr ?? '');
        resolve({
          ok: !error,
          code: error ? (typeof err?.code === 'number' ? err.code : null) : 0,
          stdout: out,
          stderr: errText || (err?.message ?? ''),
        });
      },
    );
  });
}

export function homeDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return env.HOME || env.USERPROFILE || homedir();
}

/** Herdr app home: `$HERDR_APP_HOME`, else `$XDG_CONFIG_HOME/herdr-app`, else `~/.config/herdr-app`. */
export function herdrAppHome(env: NodeJS.ProcessEnv = process.env, home = homeDirectory(env)): string {
  const explicit = env.HERDR_APP_HOME;
  if (explicit) return explicit;
  return join(env.XDG_CONFIG_HOME || join(home, '.config'), 'herdr-app');
}

/** `~` / `~/...` expansion validated like the Herdr worktree mod's `worktrees.directory`. */
export function resolveWorktreeDirectory(raw: string, home = homeDirectory()): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('worktrees.directory must be a non-empty path.');
  }
  let dir = raw.replace(/\\/g, '/');
  const normalizedHome = home.replace(/\\/g, '/').replace(/\/$/, '');
  if (dir === '~' || dir.startsWith('~/')) dir = normalizedHome + dir.slice(1);
  if (!dir.startsWith('/') && !/^[A-Za-z]:\//.test(dir)) {
    throw new Error('worktrees.directory must be an absolute path or start with ~/.');
  }
  return dir.replace(/\/+$/, '') || dir;
}

/** The worktree directory configured in Herdr app's settings.json, or null when not set. */
export function parseWorktreeDirectorySetting(rawText: string | null): string | null {
  if (rawText === null) return null;
  const parsed = JSON.parse(rawText) as unknown;
  const root = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : {};
  const worktrees = root.worktrees && typeof root.worktrees === 'object' && !Array.isArray(root.worktrees)
    ? root.worktrees as Record<string, unknown>
    : {};
  const directory = worktrees.directory;
  if (directory === undefined || directory === null) return null;
  if (typeof directory !== 'string' || !directory.trim()) {
    throw new Error('worktrees.directory must be a non-empty path.');
  }
  return directory;
}

export async function readHerdrWorktreeRoot(deps: Pick<WorktreeManagerDeps, 'env' | 'home'> = {}): Promise<string> {
  const env = deps.env ?? process.env;
  const home = deps.home ?? homeDirectory(env);
  const settingsPath = join(herdrAppHome(env, home), 'settings.json');
  let rawText: string | null = null;
  try {
    rawText = await readFile(settingsPath, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') throw new Error(`cannot read ${settingsPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  let configured: string | null;
  try {
    configured = parseWorktreeDirectorySetting(rawText);
  } catch (error) {
    throw new Error(`invalid ${settingsPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return resolveWorktreeDirectory(configured ?? HERDR_DEFAULT_WORKTREE_DIR, home);
}

/** Herdr app's checkout folder slug for a branch (`/` and other punctuation become `-`). */
export function worktreePathSlug(branch: string): string {
  const normalized = branch.normalize('NFC');
  const name = normalized.replace(/[^\p{L}\p{M}\p{N}._-]+/gu, '-').replace(/^-+|-+$/g, '');
  if (name) return name;
  let hash = 2166136261;
  for (const char of normalized) {
    hash = Math.imul(hash ^ char.codePointAt(0)!, 16777619);
  }
  return `branch-${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

export function defaultWorktreeBranch(description: string, taskId: string): string {
  const slug = slugifyTask(description) || 'task';
  const id = taskId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8) || 'task';
  return `pihc/${slug}-${id}`;
}

export interface WorktreeListEntry {
  path: string;
  branch: string | null;
  main: boolean;
}

export function parseWorktreeList(output: string): WorktreeListEntry[] {
  const entries: WorktreeListEntry[] = [];
  for (const block of output.split(/\r?\n\r?\n/)) {
    let path: string | null = null;
    let branch: string | null = null;
    let bare = false;
    let prunable = false;
    for (const rawLine of block.split(/\r?\n/)) {
      const line = rawLine.replace(/\r$/, '');
      if (line.startsWith('worktree ')) path = line.slice('worktree '.length);
      else if (line.startsWith('branch ')) {
        const ref = line.slice('branch '.length);
        branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
      } else if (line === 'bare') bare = true;
      else if (line === 'prunable' || line.startsWith('prunable ')) prunable = true;
    }
    if (!path || bare || prunable) continue;
    entries.push({ path, branch, main: entries.length === 0 });
  }
  return entries;
}

function normalizePathForCompare(value: string): string {
  let replaced = value.replace(/\\/g, '/');
  // Keep a filesystem root (`/` or `C:/`) intact while trimming trailing separators elsewhere.
  while (replaced.length > 1 && replaced.endsWith('/') && !/^[A-Za-z]:\/$/.test(replaced)) {
    replaced = replaced.slice(0, -1);
  }
  return replaced;
}

function pathKey(value: string, platform: NodeJS.Platform): string {
  const normalized = normalizePathForCompare(value);
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function sameCheckoutPath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  return pathKey(a, platform) === pathKey(b, platform);
}

/** True when `candidate` is the checkout itself or a path inside it (platform path casing). */
export function pathWithinCheckout(
  candidate: string,
  checkoutPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const candidateKey = pathKey(candidate, platform);
  const checkoutKey = pathKey(checkoutPath, platform);
  if (candidateKey === checkoutKey) return true;
  const prefix = checkoutKey.endsWith('/') ? checkoutKey : `${checkoutKey}/`;
  return candidateKey.startsWith(prefix);
}

async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolvePath(path);
  }
}

async function canonicalPotentialPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    const parent = dirname(path);
    try {
      return join(await realpath(parent), basename(path));
    } catch {
      return resolvePath(path);
    }
  }
}

function expandUserPath(raw: string, baseCwd: string, home: string): string {
  let value = raw;
  const normalizedHome = home.replace(/\\/g, '/').replace(/\/$/, '');
  const slash = value.replace(/\\/g, '/');
  if (slash === '~' || slash.startsWith('~/')) {
    value = normalizedHome + slash.slice(1);
    return resolvePath(value);
  }
  return resolvePath(baseCwd, value);
}

function firstLine(text: string): string {
  return text.trim().split(/\r?\n/).find(Boolean) ?? '';
}

export function parseWorktreeParams(
  params: Record<string, unknown> | undefined,
  meta: { description: string; taskId: string },
): { ok: true; request: WorktreeRequest | null } | { ok: false; error: string } {
  const root = params ?? {};
  const rawMode = root.worktree;
  const auxKeys = ['worktree_branch', 'worktree_base', 'worktree_path'] as const;
  const providedAux = auxKeys.filter((key) => {
    const value = root[key];
    return value !== undefined && value !== null && value !== '';
  });
  if (rawMode === undefined || rawMode === null || rawMode === '') {
    if (providedAux.length > 0) {
      return { ok: false, error: `\`${providedAux[0]}\` requires \`worktree: "create"\` or \`worktree: "open"\`.` };
    }
    return { ok: true, request: null };
  }
  if (typeof rawMode !== 'string') {
    return { ok: false, error: '`worktree` must be "create" or "open".' };
  }
  const mode = rawMode.trim().toLowerCase();
  if (mode !== 'create' && mode !== 'open') {
    return { ok: false, error: '`worktree` must be "create" or "open".' };
  }
  const readOptional = (key: typeof auxKeys[number]): { ok: true; value: string | null } | { ok: false; error: string } => {
    const value = root[key];
    if (value === undefined || value === null) return { ok: true, value: null };
    if (typeof value !== 'string') return { ok: false, error: `\`${key}\` must be a non-empty string.` };
    const trimmed = value.trim();
    if (!trimmed) return { ok: false, error: `\`${key}\` must be a non-empty string.` };
    return { ok: true, value: trimmed };
  };
  const branch = readOptional('worktree_branch');
  if (!branch.ok) return branch;
  const base = readOptional('worktree_base');
  if (!base.ok) return base;
  const path = readOptional('worktree_path');
  if (!path.ok) return path;
  if (mode === 'open') {
    if (base.value) return { ok: false, error: '`worktree_base` is only valid with `worktree: "create"`.' };
    if ((branch.value === null) === (path.value === null)) {
      return { ok: false, error: 'worktree "open" requires exactly one of `worktree_path` or `worktree_branch`.' };
    }
  }
  return {
    ok: true,
    request: {
      mode,
      branch: branch.value,
      base: base.value,
      path: path.value,
      description: meta.description,
      taskId: meta.taskId,
    },
  };
}

async function validateBranchName(runGit: GitRunner, repoTop: string, branch: string): Promise<string | null> {
  if (!branch || branch.trim() !== branch || branch.startsWith('-') || /[\x00-\x1f\x7f]/.test(branch)) {
    return `invalid worktree branch "${branch}"`;
  }
  const checked = await runGit(repoTop, ['check-ref-format', `refs/heads/${branch}`]);
  if (!checked.ok) return `invalid worktree branch "${branch}"`;
  return null;
}

function validateBaseName(base: string): string | null {
  if (!base || base.trim() !== base || base.startsWith('-') || /[\x00-\x1f\x7f]/.test(base)) {
    return `invalid worktree base "${base}"`;
  }
  return null;
}

function availableWorktreesText(entries: readonly WorktreeListEntry[]): string {
  if (entries.length === 0) return '(none)';
  return entries.map((entry) => `${entry.branch ?? '(detached)'} @ ${entry.path}`).join(', ');
}

async function canonicalizeEntries(entries: readonly WorktreeListEntry[]): Promise<WorktreeListEntry[]> {
  return Promise.all(entries.map(async (entry) => ({ ...entry, path: await canonicalPath(entry.path) })));
}

export function createWorktreeManager(deps: WorktreeManagerDeps = {}): WorktreeManager {
  const git: GitRunner = deps.runGit ?? runGit;
  const env = deps.env ?? process.env;
  const home = deps.home ?? homeDirectory(env);

  async function prepare(masterCwd: string, request: WorktreeRequest): Promise<WorktreePrepareResult> {
    try {
      const topResult = await git(masterCwd, ['rev-parse', '--show-toplevel']);
      if (!topResult.ok) {
        return { ok: false, error: `not inside a git worktree (${firstLine(topResult.stderr) || 'git rev-parse failed'})` };
      }
      const top = await canonicalPath(topResult.stdout.trim());
      if (!top) return { ok: false, error: 'git rev-parse returned no worktree root' };
      const listResult = await git(top, ['worktree', 'list', '--porcelain']);
      if (!listResult.ok) {
        return { ok: false, error: `git worktree list failed: ${firstLine(listResult.stderr) || 'unknown git error'}` };
      }
      const parsed = parseWorktreeList(listResult.stdout);
      const entries = await canonicalizeEntries(parsed.length > 0 ? parsed : [{ path: top, branch: null, main: true }]);
      const mainEntry = entries.find((entry) => entry.main) ?? entries[0];
      const repoRoot = mainEntry ? await canonicalPath(mainEntry.path) : top;
      const repoName = basename(repoRoot);

      if (request.mode === 'create') {
        const branch = request.branch ?? defaultWorktreeBranch(request.description, request.taskId);
        const branchError = await validateBranchName(git, top, branch);
        if (branchError) return { ok: false, error: branchError };
        if (request.base) {
          const baseError = validateBaseName(request.base);
          if (baseError) return { ok: false, error: baseError };
        }
        const existsResult = await git(top, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
        let branchExists: boolean;
        if (existsResult.code === 0) branchExists = true;
        else if (existsResult.code === 1) branchExists = false;
        else return { ok: false, error: `git show-ref failed: ${firstLine(existsResult.stderr) || 'unknown git error'}` };
        if (branchExists && request.base) {
          return { ok: false, error: `worktree_base applies only to a new branch; branch "${branch}" already exists.` };
        }
        if (!branchExists && request.base) {
          const baseCheck = await git(top, ['rev-parse', '--verify', '--quiet', `${request.base}^{commit}`]);
          if (!baseCheck.ok) return { ok: false, error: `worktree base "${request.base}" is not a commit.` };
        }
        let destination: string;
        if (request.path) {
          destination = expandUserPath(request.path, masterCwd, home);
        } else {
          const rootDir = await readHerdrWorktreeRoot({ env, home });
          destination = join(rootDir, repoName || 'repo', worktreePathSlug(branch));
        }
        const canonicalDestination = await canonicalPotentialPath(resolvePath(destination));
        const occupied = entries.find((entry) => sameCheckoutPath(entry.path, canonicalDestination));
        if (occupied) {
          return {
            ok: false,
            error: `worktree path already exists in this repo: ${occupied.path} (use worktree: "open" to reuse it)`,
          };
        }
        const nestedIn = entries.find((entry) => pathWithinCheckout(canonicalDestination, entry.path));
        if (nestedIn) {
          return {
            ok: false,
            error: `worktree path must be outside existing checkouts (inside ${nestedIn.path})`,
          };
        }
        try {
          await mkdir(dirname(destination), { recursive: true });
        } catch (error) {
          return { ok: false, error: `cannot create worktree directory ${dirname(destination)}: ${(error as Error).message}` };
        }
        const addArgs = branchExists
          ? ['worktree', 'add', destination, branch]
          : ['worktree', 'add', '-b', branch, destination, ...(request.base ? [request.base] : [])];
        const addResult = await git(top, addArgs, GIT_WORKTREE_ADD_TIMEOUT_MS);
        if (!addResult.ok) {
          if (!branchExists) {
            // Git can create the branch before the checkout fails (e.g. occupied path);
            // remove only the branch this call was creating.
            await git(top, ['branch', '-D', branch]);
          }
          return {
            ok: false,
            error: `git worktree add failed: ${firstLine(addResult.stderr || addResult.stdout) || 'unknown git error'}`,
          };
        }
        return {
          ok: true,
          worktree: {
            mode: 'create',
            path: await canonicalPath(destination),
            branch,
            base: request.base,
            created: true,
            newBranch: !branchExists,
            repoRoot,
          },
        };
      }

      // open: locate an existing checkout of this repository, never create one.
      if (request.base) return { ok: false, error: '`worktree_base` is only valid with `worktree: "create"`.' };
      let target: WorktreeListEntry | undefined;
      if (request.path) {
        const candidate = await canonicalPotentialPath(expandUserPath(request.path, masterCwd, home));
        target = entries.find((entry) => sameCheckoutPath(entry.path, candidate));
        if (!target) {
          return {
            ok: false,
            error: `no git worktree of this repo at "${expandUserPath(request.path, masterCwd, home)}" (available: ${availableWorktreesText(entries)})`,
          };
        }
      } else if (request.branch) {
        target = entries.find((entry) => entry.branch === request.branch);
        if (!target) {
          return {
            ok: false,
            error: `no worktree of this repo has branch "${request.branch}" (available: ${availableWorktreesText(entries)})`,
          };
        }
      } else {
        return { ok: false, error: 'worktree "open" requires exactly one of `worktree_path` or `worktree_branch`.' };
      }
      return {
        ok: true,
        worktree: {
          mode: 'open',
          path: await canonicalPath(target.path),
          branch: target.branch,
          base: null,
          created: false,
          newBranch: false,
          repoRoot,
        },
      };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async function rollback(worktree: ResolvedWorktree): Promise<WorktreeRollbackResult> {
    if (!worktree.created) return { ok: true };
    // The checkout was created for this spawn; --force lets cleanup remove it even when the
    // failed worker already wrote files before spawn failed.
    const removed = await git(worktree.repoRoot, ['worktree', 'remove', '--force', worktree.path], GIT_WORKTREE_ADD_TIMEOUT_MS);
    if (!removed.ok) {
      return {
        ok: false,
        error: `git worktree remove failed: ${firstLine(removed.stderr || removed.stdout) || 'unknown git error'}`,
      };
    }
    if (worktree.newBranch && worktree.branch) {
      const deleted = await git(worktree.repoRoot, ['branch', '-D', worktree.branch]);
      if (!deleted.ok) {
        return {
          ok: false,
          error: `git branch -D failed: ${firstLine(deleted.stderr || deleted.stdout) || 'unknown git error'}`,
        };
      }
    }
    return { ok: true };
  }

  return { prepare, rollback };
}

/** Fresh Herdr app-style id (`sp`/`tb` plus 32 hex chars). */
export function freshHerdrId(prefix: 'sp' | 'tb'): string {
  return `${prefix}${randomBytes(16).toString('hex')}`;
}

/** Reuse the space already showing a checkout (exact cwd first, then a terminal inside it). */
export function findHerdrSpaceForCheckout(
  terminals: readonly Pick<TerminalInfo, 'id' | 'state' | 'cwd' | 'labels'>[],
  checkoutPath: string,
): string | null {
  let nested: string | null = null;
  for (const terminal of terminals) {
    if (terminal.state !== 'live' || terminal.id.includes('/')) continue;
    const space = terminal.labels['herdr.space'];
    if (!space) continue;
    if (sameCheckoutPath(terminal.cwd, checkoutPath)) return space;
    if (nested === null && pathWithinCheckout(terminal.cwd, checkoutPath)) nested = space;
  }
  return nested;
}

/** New space for a created checkout, or new tab in the existing space for an opened checkout. */
export async function planWorktreePlacement(
  client: CoreClientLike,
  worktree: Pick<ResolvedWorktree, 'mode' | 'path'>,
): Promise<WorktreePlacement> {
  if (worktree.mode === 'open') {
    try {
      const terminals = await client.listTerminals({ all: true });
      const space = findHerdrSpaceForCheckout(terminals, worktree.path);
      if (space) return { space, tab: freshHerdrId('tb'), reused: true };
    } catch (error) {
      swallow('worktree.findExistingSpace', error);
    }
  }
  return { space: freshHerdrId('sp'), tab: freshHerdrId('tb'), reused: false };
}
