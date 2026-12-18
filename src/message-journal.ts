/**
 * Extension-level delivery journal and per-agent inbox. hc remains the only PTY transport: these
 * records never delay, wrap, or replace terminal.send. A successful core reply means delivered
 * (pasted + Enter), never model-read; read/ack are explicit agent actions.
 */
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { platformPaths } from './platform-paths.ts';
import type { CoreClientLike, SendResult } from './core-client.ts';
import { swallow } from './swallow.ts';

export interface MessageReceipt {
  messageId: string;
  source: string;
  target: string;
  /** Sender's task identity when it is a delegated worker (the message's "identity card"). */
  taskId?: string | null;
  accepted: boolean;
  timestamp: string;
  delivered: boolean;
  queued: boolean;
  state: 'delivered' | 'failed';
  core: {
    observed: boolean;
    turn: number | null;
    status: string | null;
    started: boolean | null;
  };
  journaled: boolean;
  journal?: { outbox: boolean; inbox: boolean };
}

export interface MessageMeta {
  taskId?: string | null;
}

export interface InboxRecord extends MessageReceipt {
  direction: 'inbox' | 'outbox' | 'ack';
  text: string;
  readAt: string | null;
  ackAt: string | null;
}

function messageRoot(): string {
  return join(process.env.PI_CODING_AGENT_DIR || platformPaths.agentDataDir, 'pi-hc', 'messages');
}

function agentFile(agent: string): string {
  return join(messageRoot(), `${Buffer.from(agent).toString('base64url')}.jsonl`);
}

function parseRecords(file: string): InboxRecord[] {
  try {
    const records: InboxRecord[] = [];
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const value = JSON.parse(line) as InboxRecord;
        if (value && typeof value.messageId === 'string' && (value.direction === 'inbox' || value.direction === 'outbox' || value.direction === 'ack')) {
          records.push(value);
        }
      } catch (error) { swallow('journal.parse-line', error); }
    }
    return records;
  } catch (error) {
    swallow('journal.read', error);
    return [];
  }
}

function appendRecord(agent: string, record: InboxRecord): void {
  const file = agentFile(agent);
  mkdirSync(messageRoot(), { recursive: true });
  appendFileSync(file, `${JSON.stringify(record)}\n`);
}

export function receiptForSend(
  messageId: string,
  source: string,
  target: string,
  core: SendResult | void,
  timestamp = new Date(),
): MessageReceipt {
  return {
    messageId,
    source,
    target,
    accepted: true,
    timestamp: timestamp.toISOString(),
    delivered: true,
    queued: false,
    state: 'delivered',
    core: {
      observed: core !== undefined,
      turn: typeof core?.turn === 'number' ? core.turn : null,
      status: typeof core?.status === 'string' ? core.status : null,
      started: typeof core?.started === 'boolean' ? core.started : null,
    },
    journaled: false,
  };
}

function withTaskId(receipt: MessageReceipt, meta?: MessageMeta): MessageReceipt {
  if (meta?.taskId) return { ...receipt, taskId: meta.taskId };
  return receipt;
}

/** Persist both views after delivery. Journal failures are reported in the receipt, not retried via PTY. */
export function journalDelivered(receipt: MessageReceipt, text: string, meta?: MessageMeta): MessageReceipt {
  const next = withTaskId(receipt, meta);
  const base = { ...next, journaled: true, text, readAt: null, ackAt: null };
  let outbox = false;
  let inbox = false;
  try {
    appendRecord(next.source, { ...base, direction: 'outbox' });
    outbox = true;
  } catch (error) { swallow('journal.outbox', error); }
  try {
    appendRecord(next.target, { ...base, direction: 'inbox' });
    inbox = true;
  } catch (error) { swallow('journal.inbox', error); }
  return { ...next, journaled: outbox && inbox, journal: { outbox, inbox } };
}

export function journalFailed(
  messageId: string,
  source: string,
  target: string,
  text: string,
  error: string,
  meta?: MessageMeta,
): void {
  const receipt: MessageReceipt = withTaskId({
    messageId,
    source,
    target,
    accepted: false,
    timestamp: new Date().toISOString(),
    delivered: false,
    queued: false,
    state: 'failed',
    core: { observed: false, turn: null, status: null, started: null },
    journaled: true,
  }, meta);
  try {
    appendRecord(source, { ...receipt, direction: 'outbox', text, readAt: null, ackAt: null, error } as InboxRecord);
  } catch (error) { swallow('journal.failed', error); }
}

/** One shared send path for agents, spawn/resume, limit and sibling-failure notices. */
export async function deliverAgentMessage(
  client: Pick<CoreClientLike, 'send'>,
  source: string,
  target: string,
  text: string,
  messageId: string = randomUUID(),
  meta?: MessageMeta,
): Promise<MessageReceipt> {
  try {
    const core = await client.send(target, text);
    return journalDelivered(receiptForSend(messageId, source, target, core), text, meta);
  } catch (error) {
    journalFailed(messageId, source, target, text, error instanceof Error ? error.message : String(error), meta);
    throw error;
  }
}

export function listInbox(agent: string, includeAcknowledged = false): InboxRecord[] {
  const records = parseRecords(agentFile(agent));
  const acknowledgements = new Map(records.filter((record) => record.direction === 'ack').map((record) => [record.messageId, record]));
  return records
    .filter((record) => record.direction === 'inbox')
    .map((record) => {
      const ack = acknowledgements.get(record.messageId);
      return ack ? { ...record, readAt: ack.readAt, ackAt: ack.ackAt } : record;
    })
    .filter((record) => includeAcknowledged || !record.ackAt)
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
}

/** Ack is append-only local bookkeeping; it neither rewrites an outbox nor claims model consumption. */
export function acknowledgeInbox(agent: string, messageId: string): InboxRecord | null {
  const existing = listInbox(agent, true).find((record) => record.messageId === messageId);
  if (!existing) return null;
  if (existing.ackAt) return existing;
  const at = new Date().toISOString();
  appendRecord(agent, { ...existing, direction: 'ack', readAt: at, ackAt: at });
  return { ...existing, readAt: at, ackAt: at };
}
