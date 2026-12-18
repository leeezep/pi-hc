/** Persistent notice dedupe keys under `<agentRoot>/pi-hc/notices`. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createNoticeKeyStore, noticeKeyFile } from '../src/notice-store.ts';
import { withCleanup } from './test-utils.ts';

test('notice key store appends, loads distinct keys and compacts to the newest window', withCleanup(async (cleanup) => {
  const root = cleanup.tempDir('notice-store');
  cleanup.env().set('PI_CODING_AGENT_DIR', root.path);
  const store = createNoticeKeyStore('t1');
  assert.deepEqual(store.load(), []);
  store.record(['error:t2:1', 'silent_done:t3:2']);
  assert.deepEqual(store.load(), ['error:t2:1', 'silent_done:t3:2']);
  store.record(['error:t2:1', 'blocked:t4:3']);

  const file = noticeKeyFile('t1');
  appendFileSync(file, 'not-json\n');
  assert.deepEqual(store.load(), ['error:t2:1', 'silent_done:t3:2', 'blocked:t4:3'], 'duplicates and torn lines are skipped');

  const many = Array.from({ length: 2_100 }, (_, index) => `key-${index}`);
  store.record(many);
  const loaded = createNoticeKeyStore('t1').load();
  assert.equal(loaded.length, 1_024);
  assert.equal(loaded.at(-1), 'key-2099');
  assert.equal(loaded.includes('key-0'), false, 'old keys are compacted away');
  assert.equal(createdForRoot(root.path), file);

  // Unwritable locations never throw and simply keep dedupe in memory.
  const blockedRoot = join(root.path, 'not-a-dir');
  writeFileSync(blockedRoot, 'a file blocks mkdirSync on every platform');
  const blocked = createNoticeKeyStore('t1', { root: blockedRoot });
  blocked.record(['x']);
  assert.deepEqual(blocked.load(), []);
}));

function createdForRoot(root: string): string {
  return noticeKeyFile('t1', root);
}
