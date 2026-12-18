/**
 * Soft active-subagent capacity advisory. The default limit (8) is shared by the whole hc tree
 * rooted at the top-level agent; the root never consumes a slot. Admission is never rejected:
 * once the advisory is exceeded, spawn/resume/fork still proceed and return a warning so the
 * user and the calling agent decide whether more delegation is appropriate.
 */
import { mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { CoreClientLike } from './core-client.ts';
import { platformPaths } from './platform-paths.ts';
import { swallow } from './swallow.ts';

export const MAX_ACTIVE_ENV = 'PI_HC_MAX_ACTIVE_SUBAGENTS';
export const DEFAULT_MAX_ACTIVE_SUBAGENTS = 8;
const RESERVATION_STALE_MS = 10 * 60_000;

export interface CapacitySnapshot {
  root: string;
  running: number;
  residents: number;
  reservations: number;
  limit: number;
  remaining: number;
  terminals: string[];
  soft: true;
  exceeded: boolean;
  warning: string | null;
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

export function capacityWarning(root: string, limit: number, running: number): string | null {
  if (running <= limit) return null;
  return `Soft capacity notice: root ${root} tree has ${running} live subagents (soft limit ${limit}). This is advisory only and never blocks creation. Inform the user and let the agent/user decide whether continuing to create agents is still appropriate.`;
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
    } catch (error) { swallow('capacity.readReservation', error); }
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
  // A live materializing/starting/working/idle/done/blocked/stopping child counts as a resident.
  // Only finished/exited or removed terminals release it. The top-level root never consumes a slot.
  const residents = terminals.filter((terminal) => terminal.id !== root
    && terminal.state === 'live'
    && isDescendant(terminal, root, byId));
  const reservations = readReservations(root);
  const running = residents.length + reservations.length;
  const exceeded = running > limit;
  return {
    root,
    running,
    residents: residents.length,
    reservations: reservations.length,
    limit,
    remaining: Math.max(0, limit - running),
    terminals: residents.map((terminal) => terminal.id).sort(),
    soft: true,
    exceeded,
    warning: exceeded ? capacityWarning(root, limit, running) : null,
  };
}

export interface CapacityReservation {
  root: string;
  id: string;
  limit: number;
  /** Count including this reservation; may exceed the soft limit. */
  runningAfter: number;
  exceeded: boolean;
  warning: string | null;
  release(): void;
}

/** Best-effort materialization reservation. Soft capacity never rejects an admission. */
export async function reserveCapacity(
  client: Pick<CoreClientLike, 'listTerminals'>,
  currentTerminal: string,
  limit: number,
  taskId: string,
): Promise<CapacityReservation> {
  const snapshot = await observeCapacity(client, currentTerminal, limit);
  const id = randomUUID();
  const runningAfter = snapshot.running + 1;
  const exceeded = runningAfter > limit;
  const dir = capacityRoot(snapshot.root);
  try {
    mkdirSync(dir, { recursive: true });
    const record: ReservationRecord = { id, root: snapshot.root, owner: taskId, createdAt: Date.now() };
    writeFileSync(join(dir, `${id}.json`), JSON.stringify(record), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  } catch (error) { swallow('capacity.reserve', error); }
  return {
    root: snapshot.root,
    id,
    limit,
    runningAfter,
    exceeded,
    warning: exceeded ? capacityWarning(snapshot.root, limit, runningAfter) : null,
    release: () => {
      try { unlinkSync(join(dir, `${id}.json`)); } catch (error) { swallow('capacity.release', error); }
    },
  };
}
