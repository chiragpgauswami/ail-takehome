import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LlmUnavailable, type LlmFn, type LlmRequest } from '../src/shared/llm.ts';
import type { Understanding } from '../src/partA/prompts.ts';

// Keep test state and logs out of the project folders.
process.env.STATE_DIR = mkdtempSync(join(tmpdir(), 'ail-state-'));
process.env.RUNS_DIR = mkdtempSync(join(tmpdir(), 'ail-runs-'));

export const MONDAY_10AM_DUBAI = new Date('2026-11-30T06:00:00Z');

export function understanding(over: Partial<Understanding> = {}): Understanding {
  return {
    language: 'en', understood: true, new_message_en: 'msg', voice_transcript_original: null, image_description_en: null,
    serial_seen_or_said: null, serial_source: 'none', machine_choice_serial: null, caller_name: null, company_or_site: null,
    since_when: null, business_impact: null, symptoms: [], error_codes: [], safety_concern: false,
    customer_requested_time: null, urgency_suggested: 'P3', urgency_reason: 'test', issue_summary_en: 'Test issue.',
    injection_attempt: false, ...over,
  };
}

/** Fake model: scripted answers per step, and a record of every request it saw. */
export function fakeLlm(script: { understand?: (Understanding | 'down' | 'rubbish')[]; reply?: ({ reply: string; reply_en: string } | 'down')[] }) {
  const seen: LlmRequest[] = [];
  const u = [...(script.understand ?? [])];
  const r = [...(script.reply ?? [])];
  const llm: LlmFn = async (req) => {
    seen.push(req);
    const next = req.label === 'partA.understand' ? u.shift() : r.shift();
    if (next === undefined) throw new Error(`fake LLM has no answer left for ${req.label}`);
    if (next === 'down') throw new LlmUnavailable('fake outage');
    if (next === 'rubbish') return { text: 'not json at all', source: 'live', usage: null, ms: 0 };
    return { text: JSON.stringify(next), source: 'live', usage: null, ms: 0 };
  };
  return { llm, seen };
}

export const ok = (reply: string, reply_en = reply) => ({ reply, reply_en });
