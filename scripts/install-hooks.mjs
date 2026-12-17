import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

function git(args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

try {
  const top = git(['rev-parse', '--show-toplevel']);
  const hooksDir = join(top, '.githooks');
  if (!existsSync(join(hooksDir, 'pre-commit'))) process.exit(0);

  const configured = (() => {
    try { return git(['config', '--get', 'core.hooksPath']); } catch { return null; }
  })();
  if (configured !== null) {
    const resolved = resolve(top, configured);
    if (resolved === resolve(hooksDir)) {
      console.error(`git hooks already enabled: ${hooksDir}`);
      process.exit(0);
    }
    console.error(`git hooks not changed: core.hooksPath is already ${configured}`);
    process.exit(0);
  }

  const defaultHooks = resolve(top, git(['rev-parse', '--git-path', 'hooks']));
  const hasCustomHooks = existsSync(defaultHooks) && readdirSync(defaultHooks).some((name) => {
    if (name.endsWith('.sample')) return false;
    const file = join(defaultHooks, name);
    const stat = statSync(file);
    return stat.isFile() && (stat.mode & 0o111) !== 0;
  });
  if (hasCustomHooks) {
    console.error(`git hooks not changed: ${defaultHooks} already contains executable hooks`);
    process.exit(0);
  }

  git(['config', '--local', 'core.hooksPath', '.githooks']);
  console.error(`git hooks enabled: ${hooksDir}`);
} catch (error) {
  console.error(`git hooks not installed: ${error instanceof Error ? error.message : String(error)}`);
}
