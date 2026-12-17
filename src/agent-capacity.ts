/**
 * Shared active-subagent admission. Capacity is derived from the real hc parent tree, so master and
 * nested extension processes observe the same pool. A short atomic-file transaction covers the
 * materialization window before terminal.spawn has returned a live terminal.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { CoreClientLike } from './core-client.ts';
import { platformPaths } from './platform-paths.ts';

export const MAX_ACTIVE_ENV = 'PI_HC_MAX_ACTIVE_SUBAGENTS';
export const DEFAULT_MAX_ACTIVE_SUBAGENTS = 8;
const RESERVATION_STALE_MS = 10 * 60_000;
const LOCK_STALE_MS = 30_000;

export interface CapacitySnapshot {
  root: string;
  running: number;
  residents: number;
  reservations: number;
  limit: number;
  remaining: number;
  terminals: string[];
}

export class CapacityLimitError extends Error {
  readonly code = 'ACTIVATION_LIMIT_REACHED';
  readonly snapshot: CapacitySnapshot;
  constructor(snapshot: CapacitySnapshot) {
    super(`active subagent capacity reached (${snapshot.running}/${snapshot.limit}) for tree ${snapshot.root}; reuse or remove a resident child, then retry`);
    this.name = 'CapacityLimitError';
    this.snapshot = snapshot;
  }
}

export function configuredMaxActiveSubagents(settings: unknown, env: NodeJS.ProcessEnv = process.env): number {
  const group = (settings as { 'pi-hc'?: { maxActiveSubagents?: unknown } } | undefined)?.['pi-hc'];
  const raw = env[MAX_ACTIVE_ENV] ?? group?.maxActiveSubagents;
  if (raw === undefined || raw === null || raw === '') return DEFAULT_MAX_ACTIVE_SUBAGENTS;
  const value = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error('pi-hc.maxActiveSubagents / PI_HC_MAX_ACTIVE_SUBAGENTS must be a positive safe integer.');
  }
  return value;
}

function capacityRoot(root: string): string {
  const base = process.env.PI_CODING_AGENT_DIR || platformPaths.agentDataDir;
  return join(base, 'pi-hc', 'capacity', encodeURIComponent(root));
}

interface ReservationRecord {
  id: string;
  root: string;
  owner: string;
  createdAt: number;
}

function readReservations(root: string, now = Date.now()): ReservationRecord[] {
  const dir = capacityRoot(root);
  const records: ReservationRecord[] = [];
  let names: string[];
  try { names = readdirSync(dir); } catch { return records; }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = join(dir, name);
    try {
      const record = JSON.parse(readFileSync(file, 'utf8')) as ReservationRecord;
      if (record.root !== root || !Number.isFinite(record.createdAt)) continue;
      if (now - record.createdAt > RESERVATION_STALE_MS) {
        unlinkSync(file);
        continue;
      }
      records.push(record);
    } catch { /* a concurrent release or torn reservation is not a live resident */ }
  }
  return records;
}

function terminalById(terminals: Array<{ id: string; parent: string | null }>): Map<string, { id: string; parent: string | null }> {
  return new Map(terminals.map((terminal) => [terminal.id, terminal]));
}

function isDescendant(
  terminal: { id: string; parent: string | null },
  root: string,
  byId: Map<string, { id: string; parent: string | null }>,
): boolean {
  let parent = terminal.parent;
  const seen = new Set<string>();
  while (parent && !seen.has(parent)) {
    if (parent === root) return true;
    seen.add(parent);
    parent = byId.get(parent)?.parent ?? null;
  }
  return false;
}

export async function observeCapacity(
  client: Pick<CoreClientLike, 'listTerminals'>,
  currentTerminal: string,
  limit: number,
): Promise<CapacitySnapshot> {
  const terminals = await client.listTerminals({ all: true });
  const byId = terminalById(terminals);
  let root = currentTerminal;
  let parent = byId.get(currentTerminal)?.parent ?? null;
  const seen = new Set<string>([currentTerminal]);
  while (parent && byId.has(parent) && !seen.has(parent)) {
    root = parent;
    seen.add(parent);
    parent = byId.get(parent)?.parent ?? null;
  }
  // A live materializing/starting/working/idle/done/blocked/stopping child consumes one slot.
  // Only finished/exited or removed terminals release it. The top-level root never consumes one.
  const residents = terminals.filter((terminal) => terminal.id !== root
    && terminal.state === 'live'
    && isDescendant(terminal, root, byId));
  const reservations = readReservations(root);
  const running = residents.length + reservations.length;
  return {
    root,
    running,
    residents: residents.length,
    reservations: reservations.length,
    limit,
    remaining: Math.max(0, limit - running),
    terminals: residents.map((terminal) => terminal.id).sort(),
  };
}

export interface CapacityReservation {
  root: string;
  id: string;
  release(): void;
}

async function acquireLock(root: string): Promise<() => void> {
  const dir = capacityRoot(root);
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, '.lock');
  const deadline = Date.now() + 2_000;
  for (;;) {
    try {
      mkdirSync(lock);
      return () => rmSync(lock, { recursive: true, force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) rmSync(lock, { recursive: true, force: true });
      } catch { /* lock was concurrently released */ }
      if (Date.now() >= deadline) throw new Error(`capacity check for ${root} is busy; retry the admission`);
      await delay(5);
    }
  }
}

/** Reserve before spawn/new resume/fork. Caller must release in finally after materialization. */
export async function reserveCapacity(
  client: Pick<CoreClientLike, 'listTerminals'>,
  currentTerminal: string,
  limit: number,
  taskId: string,
): Promise<CapacityReservation> {
  // Find the actual root before taking its lock. This list is repeated under the lock by snapshot.
  const initial = await observeCapacity(client, currentTerminal, limit);
  const unlock = await acquireLock(initial.root);
  try {
    const snapshot = await observeCapacity(client, currentTerminal, limit);
    if (snapshot.root !== initial.root) throw new Error('agent tree changed during capacity admission; retry');
    if (snapshot.running >= limit) throw new CapacityLimitError(snapshot);
    const id = randomUUID();
    const dir = capacityRoot(snapshot.root);
    const record: ReservationRecord = { id, root: snapshot.root, owner: taskId, createdAt: Date.now() };
    writeFileSync(join(dir, `${id}.json`), JSON.stringify(record), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    return {
      root: snapshot.root,
      id,
      release: () => {
        try { unlinkSync(join(dir, `${id}.json`)); } catch { /* already released/stale */ }
      },
    };
  } finally {
    unlock();
  }
}

/** Useful for tests and defensive cleanup without treating reservations as resident terminals. */
export function hasCapacityState(root: string): boolean {
  return existsSync(capacityRoot(root));
}
