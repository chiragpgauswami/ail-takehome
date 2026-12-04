// Runs scenario files (same format as sample_data/partA/scenarios_visible.json) end to end.
//   npm run scenarios                          -> the 7 visible scenarios + scripted customer follow-ups
//   npm run scenarios -- my_scenarios.json     -> any other file in the same format
//   add --interactive to answer follow-up questions yourself when no scripted answer exists
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { makeGemini, llmMode } from '../shared/llm.ts';
import { ROOT, SAMPLE_A } from '../shared/paths.ts';
import { runsDir } from '../shared/log.ts';
import { loadRefData } from './data.ts';
import { closeConversation } from './store.ts';
import { customerSays, mediaFromFile } from './session.ts';
import type { TurnResult } from './engine.ts';

type ScenarioMsg = { type: 'text'; content: string } | { type: 'voice' | 'image'; file: string };
type Scenario = { id: string; title: string; from_phone: string; messages: ScenarioMsg[] };

const args = process.argv.slice(2);
const interactive = args.includes('--interactive');
const file = resolve(args.find((a) => !a.startsWith('--')) ?? join(SAMPLE_A, 'scenarios_visible.json'));
const followupsFile = join(ROOT, 'scenarios', 'followups.json');
const followups: Record<string, string[]> = existsSync(followupsFile) ? JSON.parse(readFileSync(followupsFile, 'utf8')) : {};
// Fixed clock (Monday 30 Nov 2026, 10:00 Dubai) so runs are repeatable; desk is open.
const fixedNow = new Date(process.env.SCENARIO_NOW ?? '2026-11-30T06:00:00Z');

const scenarios: Scenario[] = JSON.parse(readFileSync(file, 'utf8')).scenarios;
const deps = { data: loadRefData(), llm: makeGemini(), now: () => fixedNow };
const rl = interactive ? createInterface({ input: process.stdin, output: process.stdout }) : null;
const summary: unknown[] = [];

console.log(`LLM mode: ${llmMode()}  |  scenarios: ${file}\n`);
for (const s of scenarios) {
  console.log(`\n=== ${s.id}: ${s.title}  (from ${s.from_phone})`);
  closeConversation(s.from_phone);
  let res: TurnResult | undefined;
  let rounds = 0;
  let lastAsked = false;
  const askedThisTurn = () => {
    const now = res?.conversation.questionRounds ?? 0;
    const asked = now > rounds;
    rounds = now;
    return asked;
  };
  for (const m of s.messages) {
    if (m.type === 'text') {
      console.log(`  customer > ${m.content}`);
      res = await customerSays(s.from_phone, { text: m.content }, deps);
    } else {
      console.log(`  customer > [${m.type}] ${m.file}`);
      res = await customerSays(s.from_phone, { media: mediaFromFile(join(dirname(file), m.file), m.type) }, deps);
    }
    for (const r of res.replies) console.log(`  assistant > ${r}`);
    lastAsked = askedThisTurn();
  }
  const queue = [...(followups[s.id] ?? [])];
  for (let round = 0; res && round < 4; round++) {
    if (!lastAsked) break;
    let answer = queue.shift();
    if (answer === undefined && rl) answer = (await rl.question('  you, as customer (empty = stop) > ')).trim() || undefined;
    if (answer === undefined) break;
    console.log(`  customer > ${answer}`);
    res = await customerSays(s.from_phone, { text: answer }, deps);
    for (const r of res.replies) console.log(`  assistant > ${r}`);
    lastAsked = askedThisTurn();
  }
  if (!res) continue;
  const t = res.ticket;
  console.log(`  -> ticket ${res.conversation.id}: ${t.status}, ${t.urgency_suggested}, verified=${t.customer_verified}, machine=${t.machine_serial ?? '-'} (${t.machine_match}), lang=${t.customer_language}${t.duplicate_of ? `, duplicate_of=${t.duplicate_of}` : ''}`);
  summary.push({ scenario: s.id, ref: res.conversation.id, ticket: t });
}
rl?.close();
mkdirSync(join(runsDir(), 'partA'), { recursive: true });
writeFileSync(join(runsDir(), 'partA', 'scenarios_summary.json'), JSON.stringify(summary, null, 2));
console.log(`\nTickets are in the dispatcher queue (npm run dispatcher -- list). Full logs: runs/partA/`);
