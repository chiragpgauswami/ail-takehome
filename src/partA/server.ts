// Small web UI: a WhatsApp-like customer chat at / and the dispatcher queue at /dispatcher.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { makeGemini, llmMode } from '../shared/llm.ts';
import { SAMPLE_A } from '../shared/paths.ts';
import { loadRefData } from './data.ts';
import { approveVisit, closeConversation, listQueue, readOutbox } from './store.ts';
import { customerSays, mediaFromFile, mediaFromUpload } from './session.ts';

const PORT = Number(process.env.PORT ?? 3000);
const deps = { data: loadRefData(), llm: makeGemini() };
const page = (name: string) => readFileSync(new URL(`./web/${name}`, import.meta.url), 'utf8');

const samples = () => [
  ...readdirSync(join(SAMPLE_A, 'audio')).map((f) => `audio/${f}`),
  ...readdirSync(join(SAMPLE_A, 'images')).map((f) => `images/${f}`),
];

async function body(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}
const json = (res: ServerResponse, code: number, v: unknown) => {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(v));
};

createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://x');
    if (req.method === 'GET' && url.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(page('chat.html')); }
    if (req.method === 'GET' && url.pathname === '/dispatcher') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(page('dispatcher.html')); }
    if (req.method === 'GET' && url.pathname === '/api/info') {
      const phones = deps.data.customers.flatMap((c) => c.contacts.map((x) => ({ phone: x.phone, label: `${x.name} (${c.name})` })));
      return json(res, 200, { mode: llmMode(), phones, samples: samples() });
    }
    if (req.method === 'POST' && url.pathname === '/api/message') {
      const b = await body(req);
      if (!b.phone || (!b.text && !b.sample && !b.upload)) return json(res, 400, { error: 'phone and a message are required' });
      if (b.sample && !samples().includes(b.sample)) return json(res, 400, { error: 'unknown sample file' });
      const media = b.sample
        ? mediaFromFile(join(SAMPLE_A, b.sample), b.sample.startsWith('audio/') ? 'voice' : 'image')
        : b.upload ? mediaFromUpload(b.upload.name, b.upload.base64) : undefined;
      const r = await customerSays(b.phone, { text: b.text || undefined, media }, deps);
      return json(res, 200, { replies: r.replies, ref: r.conversation.id, ticket: r.ticket });
    }
    if (req.method === 'POST' && url.pathname === '/api/reset') { closeConversation((await body(req)).phone); return json(res, 200, { ok: true }); }
    if (req.method === 'GET' && url.pathname === '/api/queue') return json(res, 200, listQueue());
    if (req.method === 'GET' && url.pathname === '/api/outbox') {
      const phone = url.searchParams.get('phone');
      return json(res, 200, readOutbox().filter((m) => !phone || m.to === phone));
    }
    if (req.method === 'POST' && url.pathname === '/api/approve') {
      const b = await body(req);
      try {
        return json(res, 200, approveVisit(b.ref, { visitTime: b.visitTime ?? '', dispatcher: b.dispatcher ?? '', callbackDone: !!b.callbackDone }));
      } catch (e) {
        return json(res, 400, { error: (e as Error).message });
      }
    }
    json(res, 404, { error: 'not found' });
  } catch (e) {
    console.error(e);
    json(res, 500, { error: String(e) });
  }
}).listen(PORT, () => console.log(`LLM mode: ${llmMode()}\nCustomer chat:  http://localhost:${PORT}/\nDispatcher:     http://localhost:${PORT}/dispatcher`));
