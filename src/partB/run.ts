// Part B: morning triage.
//   npm run triage                       -> sample night (sample_data/partB)
//   npm run triage -- path/to/night_dir  -> any folder with the same files and columns
//   add --no-ai to skip the AI wording step (all text from templates)
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { makeGemini, llmMode } from '../shared/llm.ts';
import { ROOT, SAMPLE_B } from '../shared/paths.ts';
import { logEvent } from '../shared/log.ts';
import { loadNight } from './data.ts';
import { buildCases } from './analyze.ts';
import { groupCases } from './group.ts';
import { draftWorkOrders, polishWithAi } from './workorders.ts';
import { renderSummary, totals } from './report.ts';

const args = process.argv.slice(2);
const dir = resolve(args.find((a) => !a.startsWith('--')) ?? SAMPLE_B);
const noAi = args.includes('--no-ai');

const started = Date.now();
const d = loadNight(dir);
const logFile = `partB/triage_${d.night}.jsonl`;
logEvent(logFile, 'start', { dir, night: d.night, flags: d.flags.length, ai: noAi ? 'off' : llmMode() });

const cases = buildCases(d);
const groups = groupCases(d, cases);
const orders = draftWorkOrders(groups);
const { headline } = await polishWithAi(orders, totals(d, cases, groups), noAi ? null : makeGemini(), logFile);

const out = join(process.env.OUT_DIR || join(ROOT, 'out', 'partB'), d.night);
mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'morning_summary.md'), renderSummary(d, cases, groups, orders, headline));
writeFileSync(join(out, 'groups.json'), JSON.stringify(groups.map((g) => ({ ...g, cases: g.cases.map((c) => ({ meter: c.meter, rules: c.rules, flags: c.flags.map((f) => f.flag_id), money: c.money })) })), null, 2));
writeFileSync(join(out, 'work_orders.json'), JSON.stringify(orders, null, 2));
logEvent(logFile, 'done', { ms: Date.now() - started, groups: groups.length, work_orders: orders.length, ai_bodies: orders.filter((o) => o.body_source === 'ai').length });

const t = totals(d, cases, groups);
console.log(`Night ${d.night}: ${t.flags} flags on ${t.meters} meters -> ${t.groups} groups (${t.shared_cause_groups} shared causes), ${orders.length} draft work orders.`);
console.log(`AED at risk: ${t.aed_per_night}/night, ${t.aed_total_so_far} so far.  AI wording: ${noAi ? 'off' : `${orders.filter((o) => o.body_source === 'ai').length}/${orders.length} work orders passed the fact check`}.`);
console.log(`Summary: ${join(out, 'morning_summary.md')}\nReview:  npm run review`);
