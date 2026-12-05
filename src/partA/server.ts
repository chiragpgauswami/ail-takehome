// Small web UI: a WhatsApp-like customer chat at / and the admin panel (dispatcher queue, Part B triage, monitoring) at /admin.
// Only reads and calls the same functions the CLIs use; the assistant flow itself lives in engine.ts.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, extname } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { makeGemini, llmMode } from '../shared/llm.ts';
import { ROOT, SAMPLE_A } from '../shared/paths.ts';
import { logEvent, runsDir } from '../shared/log.ts';
import { applyReview, type WorkOrder } from '../partB/workorders.ts';
import { loadRefData } from './data.ts';
import { approveVisit, closeConversation, listQueue, loadConversation, readOutbox } from './store.ts';
import { customerSays, mediaFromFile, mediaFromUpload } from './session.ts';

const PORT = Number(process.env.PORT ?? 3000);
const deps = { data: loadRefData(), llm: makeGemini() };
const page = (name: string) => readFileSync(new URL(`./web/${name}`, import.meta.url), 'utf8');

const samples = () => [
  ...readdirSync(join(SAMPLE_A, 'audio')).map((f) => `audio/${f}`),
  ...readdirSync(join(SAMPLE_A, 'images')).map((f) => `images/${f}`),
];


const readJsonFile = (p: string) => JSON.parse(readFileSync(p, 'utf8'));
const scenarioFiles = [join(SAMPLE_A, 'scenarios_visible.json'), join(ROOT, 'scenarios', 'extra_scenarios.json')];
function presets() {
  const follow = existsSync(join(ROOT, 'scenarios', 'followups.json')) ? readJsonFile(join(ROOT, 'scenarios', 'followups.json')) : {};
  return scenarioFiles.filter(existsSync).flatMap((f) => readJsonFile(f).scenarios).map((s: any) => ({
    id: s.id, title: s.title, phone: s.from_phone,
    messages: s.messages.map((m: any) => (m.type === 'text' ? { type: 'text', text: m.content } : { type: m.type, sample: m.file })),
    followups: follow[s.id] ?? [],
  }));
}

// ---- Part B: latest triage output, written by `npm run triage` ----
const outRoot = () => process.env.OUT_DIR || join(ROOT, 'out', 'partB');
const latestNight = () => (existsSync(outRoot()) ? readdirSync(outRoot()).filter((n) => /^\d{4}-\d{2}-\d{2}$/.test(n)).sort().at(-1) : undefined);
function partB() {
  const night = latestNight();
  if (!night) return { night: null };
  const dir = join(outRoot(), night);
  const triageLog = readLog(join(runsDir(), 'partB', `triage_${night}.jsonl`));
  const lastStart = triageLog.map((e) => e.type).lastIndexOf('start');
  return {
    night,
    groups: readJsonFile(join(dir, 'groups.json')),
    workOrders: readJsonFile(join(dir, 'work_orders.json')),
    summaryMd: readFileSync(join(dir, 'morning_summary.md'), 'utf8'),
    lastRun: lastStart >= 0 ? triageLog.slice(lastStart) : [],
  };
}
const MAX_RUN_MS = 120_000;
const runTriage = (ai: boolean) => promisify(execFile)(process.execPath,
  ['--env-file-if-exists=.env', 'src/partB/run.ts', ...(ai ? [] : ['--no-ai'])], { cwd: ROOT, timeout: MAX_RUN_MS });

// ---- monitoring: the JSONL logs every run already writes ----
function readLog(p: string): { t: string; type: string; data: any }[] {
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
}
function monitor() {
  const out: Record<string, unknown>[] = [];
  for (const part of ['partA', 'partB']) {
    const dir = join(runsDir(), part);
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.jsonl'))) {
      for (const e of readLog(join(dir, f))) {
        const d = e.data ?? {};
        const ev: Record<string, unknown> = { t: e.t, part, source_file: f, ref: f.replace('.jsonl', ''), type: e.type };
        if (e.type === 'llm_call') Object.assign(ev, { step: d.step, ms: d.ms, src: d.source, in: d.usage?.inputTokens ?? 0, out: d.usage?.outputTokens ?? 0, guard: d.guard ?? null });
        else if (e.type === 'llm_error') Object.assign(ev, { step: d.step, error: String(d.error ?? d.message ?? '').slice(0, 200) });
        else if (e.type === 'guard_block') Object.assign(ev, { problems: d.problems ?? d });
        else if (e.type === 'reply_fallback') Object.assign(ev, { reason: d.reason });
        else if (e.type === 'ticket') Object.assign(ev, { status: d.status, urgency: d.urgency_suggested, safety: d.safety_concern, verified: d.customer_verified, lang: d.customer_language });
        else if (e.type === 'ai_text_rejected') Object.assign(ev, { id: d.id, problems: d.problems });
        else if (e.type === 'done' || e.type === 'start') Object.assign(ev, d);
        else if (e.type === 'review' || e.type === 'dispatcher_approved') Object.assign(ev, { detail: d });
        out.push(ev);
      }
    }
  }
  return out.sort((a, b) => String(a.t).localeCompare(String(b.t)));
}
const SAMPLE_MIME: Record<string, string> = { '.ogg': 'audio/ogg', '.png': 'image/png', '.jpg': 'image/jpeg' };

async function body(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  try { return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; }
  catch { throw Object.assign(new Error('request body is not valid JSON'), { status: 400 }); }
}
const json = (res: ServerResponse, code: number, v: unknown) => {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(v));
};

createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://x');
    if (req.method === 'GET' && url.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(page('chat.html')); }
    if (req.method === 'GET' && (url.pathname === '/admin' || url.pathname === '/dispatcher')) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(page('admin.html')); }
    if (req.method === 'GET' && url.pathname.startsWith('/samples/')) {
      const rel = decodeURIComponent(url.pathname.slice('/samples/'.length));
      if (!samples().includes(rel)) return json(res, 404, { error: 'not found' });
      res.writeHead(200, { 'content-type': SAMPLE_MIME[extname(rel)] ?? 'application/octet-stream' });
      return res.end(readFileSync(join(SAMPLE_A, rel)));
    }
    if (req.method === 'GET' && url.pathname === '/api/presets') return json(res, 200, presets());
    if (req.method === 'GET' && url.pathname === '/api/conversation') {
      const phone = url.searchParams.get('phone') ?? '';
      const c = loadConversation(phone);
      return json(res, 200, { ref: c?.id ?? null, transcript: c?.transcript ?? [], outbox: readOutbox().filter((m) => m.to === phone) });
    }
    if (req.method === 'GET' && url.pathname === '/api/partb') return json(res, 200, partB());
    if (req.method === 'POST' && url.pathname === '/api/partb/run') {
      const b = await body(req);
      try { const r = await runTriage(b.ai !== false); return json(res, 200, { ok: true, stdout: r.stdout, ...partB() }); }
      catch (e) { return json(res, 500, { error: (e as Error).message }); }
    }
    if (req.method === 'POST' && url.pathname === '/api/partb/review') {
      const b = await body(req);
      const night = latestNight();
      if (!night) return json(res, 400, { error: 'No triage output yet. Run triage first.' });
      const file = join(outRoot(), night, 'work_orders.json');
      const orders: WorkOrder[] = readJsonFile(file);
      const o = orders.find((x) => x.id === b.id);
      if (!o) return json(res, 404, { error: `No work order ${b.id}` });
      try { applyReview(o, b.action, b.by ?? '', { reason: b.reason, text: b.text }); }
      catch (e) { return json(res, 400, { error: (e as Error).message }); }
      writeFileSync(file, JSON.stringify(orders, null, 2));
      logEvent(`partB/review_${night}.jsonl`, 'review', { id: o.id, status: o.status, review: o.review });
      return json(res, 200, o);
    }
    if (req.method === 'GET' && url.pathname === '/api/monitor') return json(res, 200, monitor());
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
    json(res, (e as { status?: number }).status ?? 500, { error: (e as Error).message });
  }
}).listen(PORT, () => console.log(`LLM mode: ${llmMode()}\nCustomer chat:  http://localhost:${PORT}/\nAdmin:          http://localhost:${PORT}/admin`));
