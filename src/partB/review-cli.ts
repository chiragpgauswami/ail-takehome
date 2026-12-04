// Human review of draft work orders. Nothing is "sent": approved orders are only marked ready.
//   npm run review                               -> interactive: approve / edit / reject / skip each draft
//   npm run review -- list
//   npm run review -- approve WO-01 --by "Name"
//   npm run review -- reject WO-03 --by "Name" --reason "duplicate of yesterday's job"
//   npm run review -- edit WO-02 --by "Name" --text "new body"
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { ROOT } from '../shared/paths.ts';
import { logEvent } from '../shared/log.ts';
import { applyReview, type WorkOrder } from './workorders.ts';

const outRoot = process.env.OUT_DIR || join(ROOT, 'out', 'partB');
const args = process.argv.slice(2);
const opt = (n: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] ?? '' : ''; };
const night = opt('--night') || (existsSync(outRoot) ? readdirSync(outRoot).sort().at(-1) : undefined);
if (!night) { console.error('No triage output yet. Run `npm run triage` first.'); process.exit(1); }
const file = join(outRoot, night, 'work_orders.json');
const orders: WorkOrder[] = JSON.parse(readFileSync(file, 'utf8'));
const save = () => writeFileSync(file, JSON.stringify(orders, null, 2));

const decide = (o: WorkOrder, action: 'approve' | 'reject' | 'edit', by: string, extra: { reason?: string; text?: string } = {}) => {
  applyReview(o, action, by, extra);
  logEvent(`partB/review_${night}.jsonl`, 'review', { id: o.id, status: o.status, review: o.review });
};

const show = (o: WorkOrder) => {
  console.log(`\n────────────────────────────────────────────`);
  console.log(`${o.id}  [${o.status.toUpperCase()}]  to: ${o.owner}  urgency: ${o.urgency}  AED so far: ${(o.facts as any).aed_total_so_far}`);
  console.log(`${o.title}\nMeters: ${o.meters.join(', ')}\n(${o.body_source === 'ai' ? 'AI wording, fact-checked against the data' : 'template wording'})\n`);
  console.log(o.body);
};

const [cmd, id] = args;
const find = (x: string) => orders.find((o) => o.id === x) ?? (() => { throw new Error(`No work order ${x}`); })();
try {
  if (cmd === 'list') {
    for (const o of orders) console.log(`${o.id}  ${o.status.padEnd(9)} ${o.owner.padEnd(15)} ${o.urgency.padEnd(16)} ${o.title}`);
  } else if (cmd === 'approve' || cmd === 'reject' || cmd === 'edit') {
    decide(find(id), cmd, opt('--by'), { reason: opt('--reason'), text: opt('--text') });
    save();
    console.log(`${id}: ${find(id).status}`);
  } else {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const by = (await rl.question('Your name (reviewer): ')).trim();
    for (const o of orders.filter((x) => x.status === 'draft')) {
      show(o);
      const a = (await rl.question('\n[a]pprove  [e]dit  [r]eject  [s]kip  [q]uit > ')).trim().toLowerCase();
      if (a === 'q') break;
      if (a === 'a') decide(o, 'approve', by);
      if (a === 'r') decide(o, 'reject', by, { reason: await rl.question('Reason: ') });
      if (a === 'e') {
        console.log('Type the new text. End with a line containing only a dot (.)');
        const lines: string[] = [];
        for (;;) { const l = await rl.question(''); if (l.trim() === '.') break; lines.push(l); }
        decide(o, 'edit', by, { text: lines.join('\n') });
      }
      save();
    }
    rl.close();
    const c = (s: string) => orders.filter((o) => o.status === s).length;
    console.log(`\nApproved ${c('approved')}, rejected ${c('rejected')}, still draft ${c('draft')}. Saved to ${file}. Nothing was sent.`);
  }
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
}
