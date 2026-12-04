// Glue used by the web page and the scenario runner: load conversation, run a turn, save, send replies.
import { readFileSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { handleMessage, newConversation, type EngineDeps, type Incoming, type Media, type TurnResult } from './engine.ts';
import { loadConversation, saveConversation, send, upsertTicket } from './store.ts';

export async function customerSays(phone: string, msg: Incoming, deps: EngineDeps): Promise<TurnResult> {
  const now = deps.now?.() ?? new Date();
  const conv = loadConversation(phone) ?? newConversation(phone, now);
  const res = await handleMessage(conv, msg, deps);
  saveConversation(res.conversation);
  upsertTicket(conv.id, phone, res.ticket);
  for (const text of res.replies) send({ to: phone, from: 'assistant', ref: conv.id, text });
  return res;
}

const MIME: Record<string, string> = {
  '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
};

export function mediaFromFile(path: string, kind: 'voice' | 'image'): Media {
  const mimeType = MIME[extname(path).toLowerCase()];
  if (!mimeType) throw new Error(`Unsupported file type: ${path}`);
  return { kind, file: basename(path), mimeType, base64: readFileSync(path).toString('base64') };
}

export function mediaFromUpload(name: string, base64: string): Media {
  const mimeType = MIME[extname(name).toLowerCase()];
  if (!mimeType) throw new Error(`Unsupported file type: ${name}`);
  return { kind: mimeType.startsWith('audio') ? 'voice' : 'image', file: basename(name), mimeType, base64 };
}
