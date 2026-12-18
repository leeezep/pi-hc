/**
 * Persistent notice dedupe keys: a small append-only JSONL per parent agent under
 * `<agentRoot>/pi-hc/notices/<agent>.jsonl`, compacted to the most recent keys so a parent
 * restart never re-emits a notice for a status transition already reported.
 */
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { platformPaths } from './platform-paths.ts';
import { swallow } from './swallow.ts';

export interface NoticeKeyStore {
  /** Most recent distinct delivered keys, oldest first. */
  load(): string[];
  /** Append delivered keys; failures are ignored (dedupe degrades to in-memory). */
  record(keys: readonly string[]): void;
}

const MAX_LOADED_KEYS = 1_024;
const COMPACT_AFTER_LINES = 2_048;

function agentRoot(root?: string): string {
  return root ?? (process.env.PI_CODING_AGENT_DIR || platformPaths.agentDataDir);
}

export function noticeKeyFile(agentId: string, root?: string): string {
  return join(agentRoot(root), 'pi-hc', 'notices', `${Buffer.from(agentId).toString('base64url')}.jsonl`);
}

export function createNoticeKeyStore(agentId: string, opts: { root?: string } = {}): NoticeKeyStore {
  const file = noticeKeyFile(agentId, opts.root);

  function readLines(): string[] {
    try {
      return readFileSync(file, 'utf8').split('\n').filter((line) => line.trim());
    } catch (error) {
      swallow('notice-store.read', error);
      return [];
    }
  }

  return {
    load() {
      const keys: string[] = [];
      const seen = new Set<string>();
      for (const line of readLines().slice(-MAX_LOADED_KEYS)) {
        try {
          const parsed: unknown = JSON.parse(line);
          if (typeof parsed !== 'string' || !parsed || seen.has(parsed)) continue;
          seen.add(parsed);
          keys.push(parsed);
        } catch (error) { swallow('notice-store.parse', error); }
      }
      return keys;
    },
    record(keys) {
      const fresh = keys.filter((key) => typeof key === 'string' && key.length > 0);
      if (fresh.length === 0) return;
      try {
        mkdirSync(dirname(file), { recursive: true });
        appendFileSync(file, `${fresh.map((key) => JSON.stringify(key)).join('\n')}\n`);
      } catch (error) {
        swallow('notice-store.append', error);
        return;
      }
      try {
        const lines = readLines();
        if (lines.length <= COMPACT_AFTER_LINES) return;
        const keep = lines.slice(-MAX_LOADED_KEYS);
        const tmp = `${file}.tmp-${process.pid}`;
        writeFileSync(tmp, `${keep.join('\n')}\n`);
        renameSync(tmp, file);
      } catch (error) { swallow('notice-store.compact', error); }
    },
  };
}
