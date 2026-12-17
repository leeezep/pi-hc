import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  acknowledgeInbox,
  deliverAgentMessage,
  listInbox,
  receiptForSend,
} from '../src/message-journal.ts';
import { fakeCore, withCleanup } from './test-utils.ts';

test('send receipt preserves core result, journals raw PTY text once, and ack is append-only', withCleanup(async (cleanup) => {
  const dir = cleanup.tempDir('journal');
  cleanup.env().set('PI_CODING_AGENT_DIR', dir.path);
  const sends: Array<{ target: string; text: string }> = [];
  const client = fakeCore({
    send: async (target, text) => {
      sends.push({ target, text });
      return { turn: 9, status: 'submitted', started: true };
    },
  });
  const receipt = await deliverAgentMessage(client, 'parent', 'child', '<hc from="raw">task</hc>');
  assert.equal(receipt.delivered, true);
  assert.equal(receipt.queued, false);
  assert.deepEqual(receipt.core, { observed: true, turn: 9, status: 'submitted', started: true });
  assert.equal(receipt.journaled, true);
  assert.deepEqual(receipt.journal, { outbox: true, inbox: true });
  assert.deepEqual(sends, [{ target: 'child', text: '<hc from="raw">task</hc>' }], 'no wrapper/retry/replacement');
  assert.equal(listInbox('child')[0]!.messageId, receipt.messageId);

  const childFile = join(dir.path, 'pi-hc', 'messages', `${Buffer.from('child').toString('base64url')}.jsonl`);
  const parentFile = join(dir.path, 'pi-hc', 'messages', `${Buffer.from('parent').toString('base64url')}.jsonl`);
  const beforeOutbox = readFileSync(parentFile, 'utf8');
  const beforeLines = readFileSync(childFile, 'utf8').trim().split('\n').length;
  const ack = acknowledgeInbox('child', receipt.messageId);
  assert.ok(ack?.ackAt);
  assert.equal(readFileSync(childFile, 'utf8').trim().split('\n').length, beforeLines + 1);
  assert.equal(readFileSync(parentFile, 'utf8'), beforeOutbox, 'recipient ack never rewrites source outbox');
  assert.equal(listInbox('child').length, 0);
  assert.equal(listInbox('child', true)[0]!.ackAt, ack!.ackAt);
}));

test('legacy send adapters are successful observed=false receipts; core failure journals failed outbox only', withCleanup(async (cleanup) => {
  cleanup.env().set('PI_CODING_AGENT_DIR', cleanup.tempDir('journal-failure').path);
  const legacy = receiptForSend('m1', 'a', 'b', undefined);
  assert.equal(legacy.delivered, true);
  assert.equal(legacy.core.observed, false);
  const client = fakeCore({ send: async () => { throw new Error('blocked'); } });
  await assert.rejects(deliverAgentMessage(client, 'a', 'b', 'text', 'm2'), /blocked/);
  assert.equal(listInbox('b').length, 0);
}));
