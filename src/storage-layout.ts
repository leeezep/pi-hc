/**
 * Storage path layout (history, session dirs, role dirs) — the single owner of the session-dir
 * encoding, so history-store / session-tail / role-loader cannot drift apart.
 *
 * Writes use a collision-resistant encoding (`a/b` ≠ `a-b`); reads try the new name, then the legacy
 * flattened name, and when only the legacy dir exists writes keep appending there (no split ledger).
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';

/** Legacy flattening (`--F--pi-hc--`): `a/b` and `a-b` collide, but on-disk dirs use this form. */
export function sessionDirNameLegacy(cwd: string): string {
  return `--${cwd.replace(/[\\/]/g, '-').replace(/:/g, '-')}--`;
}

/** Collision-resistant name: `%` is escaped first so `/` `\` `:` round-trip (`a/b` → `--a%2Fb--`). */
export function sessionDirName(cwd: string): string {
  const encoded = cwd
    .replace(/%/g, '%25')
    .replace(/\\/g, '%5C')
    .replace(/\//g, '%2F')
    .replace(/:/g, '%3A');
  return `--${encoded}--`;
}

export function sessionDirCandidates(cwd: string): readonly string[] {
  const next = sessionDirName(cwd);
  const prev = sessionDirNameLegacy(cwd);
  return next === prev ? [next] : [next, prev];
}

/** Directory to read/write under `parent`: an existing legacy dir wins so history is not split. */
export function preferredSessionDir(parent: string, cwd: string): string {
  const names = sessionDirCandidates(cwd);
  return names.map((name) => join(parent, name)).find(existsSync) ?? join(parent, names[0]!);
}

export function historyFilePath(agentRoot: string, cwd: string): string {
  return join(agentRoot, 'pi-hc', 'history', sessionDirName(cwd), 'history.jsonl');
}

export function historyFilePathLegacy(agentRoot: string, cwd: string): string {
  return join(agentRoot, 'pi-hc', 'history', sessionDirNameLegacy(cwd), 'history.jsonl');
}

export function preferredHistoryFile(agentRoot: string, cwd: string): string {
  return join(preferredSessionDir(join(agentRoot, 'pi-hc', 'history'), cwd), 'history.jsonl');
}
