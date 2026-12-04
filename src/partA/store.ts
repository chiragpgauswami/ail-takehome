// File-backed queue (stand-in for a database): conversations, the dispatcher queue and the outbox.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stateDir } from '../shared/paths.ts';
import { logEvent } from '../shared/log.ts';
import type { Conversation, Ticket } from './engine.ts';
import { visitConfirmed } from './templates.ts';

export type QueueEntry = {
  ref: string;
  phone: string;
  updated_at: string;
  ticket: Ticket;
  dispatch: null | { visit_time: string; dispatcher: string; approved_at: string; callback_done: boolean };
};
export type OutboxMessage = { at: string; to: string; from: 'assistant' | 'dispatcher'; ref: string; text: string };

const file = (name: string) => {
  mkdirSync(stateDir(), { recursive: true });
  return join(stateDir(), name);
};
const readJson = <T>(name: string, empty: T): T =>
  existsSync(file(name)) ? JSON.parse(readFileSync(file(name), 'utf8')) : empty;
const writeJson = (name: string, v: unknown) => writeFileSync(file(name), JSON.stringify(v, null, 2));

// ---- conversations (one open conversation per phone number) ----
export const loadConversation = (phone: string): Conversation | null =>
  readJson<Record<string, Conversation>>('conversations.json', {})[phone] ?? null;
export function saveConversation(c: Conversation) {
  const all = readJson<Record<string, Conversation>>('conversations.json', {});
  all[c.phone] = c;
  writeJson('conversations.json', all);
}
export function closeConversation(phone: string) {
  const all = readJson<Record<string, Conversation>>('conversations.json', {});
  delete all[phone];
  writeJson('conversations.json', all);
}

// ---- dispatcher queue ----
export const listQueue = (): QueueEntry[] => readJson<QueueEntry[]>('queue.json', []);
export function upsertTicket(ref: string, phone: string, ticket: Ticket) {
  const q = listQueue();
  const e = q.find((x) => x.ref === ref);
  if (e) Object.assign(e, { ticket, updated_at: new Date().toISOString() });
  else q.push({ ref, phone, ticket, updated_at: new Date().toISOString(), dispatch: null });
  writeJson('queue.json', q);
}

// ---- outbox (stand-in for the WhatsApp send API) ----
export function send(m: Omit<OutboxMessage, 'at'>) {
  appendFileSync(file('outbox.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...m }) + '\n');
}
export const readOutbox = (): OutboxMessage[] =>
  existsSync(file('outbox.jsonl'))
    ? readFileSync(file('outbox.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : [];

/**
 * The ONLY code path that tells a customer a visit time. It is a human (dispatcher) action;
 * the assistant has no access to it, and the message is a fixed template, not AI text.
 */
export function approveVisit(ref: string, o: { visitTime: string; dispatcher: string; callbackDone: boolean }): OutboxMessage {
  const q = listQueue();
  const e = q.find((x) => x.ref === ref);
  if (!e) throw new Error(`No ticket ${ref}`);
  if (e.dispatch) throw new Error(`${ref} was already confirmed for ${e.dispatch.visit_time}`);
  if (!o.visitTime.trim()) throw new Error('Enter the visit time agreed with the customer');
  if (!o.dispatcher.trim()) throw new Error('Enter the dispatcher name');
  if (!e.ticket.customer_verified && !o.callbackDone) {
    throw new Error('Unverified sender: call the customer back to verify before booking (tick "callback done" / pass --callback-done)');
  }
  e.dispatch = { visit_time: o.visitTime.trim(), dispatcher: o.dispatcher.trim(), approved_at: new Date().toISOString(), callback_done: o.callbackDone };
  writeJson('queue.json', q);
  const msg = { to: e.phone, from: 'dispatcher' as const, ref, text: visitConfirmed(e.ticket.customer_language, e.dispatch.visit_time, ref) };
  send(msg);
  logEvent(`partA/${ref}.jsonl`, 'dispatcher_approved', { ...e.dispatch, message: msg.text });
  return { at: new Date().toISOString(), ...msg };
}
