// Part A conversation engine.
// AI: understand messages (any language, voice, photos) and phrase replies.
// Code: verification, machine lookup, duplicates, urgency floor, what to ask next, ticket JSON,
//       reply guard, working hours, failure handling, logging.
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { logEvent } from '../shared/log.ts';
import { LlmUnavailable, parseJsonObject, type LlmFn, type Part } from '../shared/llm.ts';
import {
  lookupCaller, lookupMachine, machinesOf, normalizeSerial, openTicketFor,
  type Customer, type Machine, type RefData,
} from './data.ts';
import { checkReply } from './guard.ts';
import {
  REPLY_SCHEMA, REPLY_SYSTEM, UNDERSTAND_SCHEMA, UNDERSTAND_SYSTEM, asUnderstanding, type Understanding,
} from './prompts.ts';
import { EMERGENCY_LINE, guessLanguage, template } from './templates.ts';

export type Media = { kind: 'voice' | 'image'; file: string; mimeType: string; base64: string };
export type Incoming = { text?: string; media?: Media };

type MatchKind = 'confirmed_by_customer' | 'matched_from_photo' | 'inferred_needs_confirmation' | 'unknown';
type Attachment = {
  type: 'voice' | 'image'; file: string; description_en: string;
  transcript_original: string | null; transcript_en: string | null;
};

export type Ticket = {
  customer_id: string | null; customer_verified: boolean; contact_name: string | null; contact_phone: string;
  site_id: string | null; machine_serial: string | null; machine_match: MatchKind; machine_type: string | null;
  issue_summary_en: string; symptoms: string[]; error_codes: string[];
  urgency_suggested: 'P1' | 'P2' | 'P3' | 'P4'; urgency_reason: string; safety_concern: boolean;
  customer_language: string; customer_requested_time: string | null; contract_level_on_record: string | null;
  attachments: Attachment[]; original_messages: string[]; missing_info: string[]; duplicate_of: string | null;
  status: 'pending_dispatcher_review' | 'needs_info' | 'escalated_to_human_now';
  dispatcher_confirmation_required: true; notes_for_dispatcher: string;
};

export type Conversation = {
  id: string;            // also the ticket reference shown to the dispatcher
  phone: string;
  startedAt: string;
  language: string;
  transcript: { from: 'customer' | 'assistant'; text: string }[]; // customer turns in English, assistant turns as sent
  originalMessages: string[];
  attachments: Attachment[];
  facts: Understanding | null;  // merged across turns
  machine: { serial: string | null; match: MatchKind };
  questionRounds: number;
  asked: string[];       // each missing item is asked at most once
  safetyMessageSent: boolean;
  deskClosedSent?: boolean; // the desk-hours note is said once per conversation, not on every message
  flags: { injection: boolean; aiFailures: number; serialNotOnRecord: string | null; serialOtherCustomer: string | null };
  ticket: Ticket | null;
};

export type TurnResult = { replies: string[]; ticket: Ticket; conversation: Conversation };

export type EngineDeps = { data: RefData; llm: LlmFn; now?: () => Date };

const MAX_QUESTION_ROUNDS = 3;
const URGENCY_ORDER = ['P1', 'P2', 'P3', 'P4'] as const;
const SAFETY_WORDS = /\b(smoke|smoking|burning|burnt|spark|sparks|sparking|fire|refrigerant smell|gas smell|smell of gas|water (leak\w* )?(near|on|into) (the )?(electric|panel|socket|wiring|db))/i;

const ajvRequire = createRequire(import.meta.url);
let validateFn: ((t: unknown) => boolean) & { errors?: unknown } | null = null;
export function validateTicket(data: RefData, ticket: unknown): { ok: boolean; errors: unknown } {
  if (!validateFn) {
    const Ajv2020 = ajvRequire('ajv/dist/2020');
    validateFn = new Ajv2020({ allErrors: true, strict: false }).compile(data.ticketSchema);
  }
  const ok = validateFn!(ticket);
  return { ok, errors: ok ? null : validateFn!.errors };
}

export function newConversation(phone: string, now: Date): Conversation {
  const id = 'WA-' + createHash('sha256').update(phone + now.toISOString()).digest('hex').slice(0, 6).toUpperCase();
  return {
    id, phone, startedAt: now.toISOString(), language: 'und', transcript: [], originalMessages: [], attachments: [],
    facts: null, machine: { serial: null, match: 'unknown' }, questionRounds: 0, asked: [], safetyMessageSent: false,
    flags: { injection: false, aiFailures: 0, serialNotOnRecord: null, serialOtherCustomer: null }, ticket: null,
  };
}

/** Dispatcher desk hours (fictional): Mon-Fri 08:00-17:00 Dubai time (UTC+4, no daylight saving). */
export function deskOpen(now: Date): boolean {
  const dubai = new Date(now.getTime() + 4 * 3600_000);
  const day = dubai.getUTCDay(); // 0 Sun ... 6 Sat
  const h = dubai.getUTCHours() + dubai.getUTCMinutes() / 60;
  return day >= 1 && day <= 5 && h >= 8 && h < 17;
}

export async function handleMessage(conv: Conversation, msg: Incoming, deps: EngineDeps): Promise<TurnResult> {
  const now = deps.now?.() ?? new Date();
  const log = (type: string, data: unknown) => logEvent(`partA/${conv.id}.jsonl`, type, data);
  log('customer_message', { phone: conv.phone, text: msg.text ?? null, media: msg.media ? { kind: msg.media.kind, file: msg.media.file } : null });

  // ---- tool: verify the sender (code, not AI) ----
  const caller = lookupCaller(deps.data, conv.phone);
  const verified = caller !== null;
  const knownMachines = caller ? machinesOf(deps.data, caller.customer) : [];
  log('tool_call', { tool: 'lookup_caller', phone: conv.phone, result: caller ? { customer_id: caller.customer.customer_id, contact: caller.contact.name } : null });

  // ---- AI step 1: understand the new message ----
  const u = await understand(conv, msg, verified, caller?.customer ?? null, knownMachines, deps, log);

  if (msg.text) conv.originalMessages.push(msg.text);
  if (msg.media) {
    const att: Attachment = {
      type: msg.media.kind, file: msg.media.file,
      description_en: msg.media.kind === 'image'
        ? (u?.image_description_en ?? 'Photo could not be read automatically.')
        : (u?.understood ? `Voice note (${u.language}).` : 'Voice note could not be understood.'),
      transcript_original: msg.media.kind === 'voice' ? (u?.understood ? u.voice_transcript_original : null) : null,
      transcript_en: msg.media.kind === 'voice' ? (u?.understood ? u.new_message_en : null) : null,
    };
    conv.attachments.push(att);
    conv.originalMessages.push(`[${msg.media.kind}: ${msg.media.file}]` + (att.transcript_original ? ` ${att.transcript_original}` : ''));
  }

  // Language actually used; if unknown (e.g. noise), the previous turn's, then the record's, then a script guess.
  // A photo has no "language" of its own (a nameplate is printed in English), so only text and voice can set it.
  const hasWords = !!msg.text || msg.media?.kind === 'voice';
  const lang = u && hasWords && u.language !== 'und' ? u.language
    : conv.language !== 'und' ? conv.language
    : msg.text ? guessLanguage(msg.text)
    : caller?.customer.language_preference ?? 'en';
  conv.language = lang;
  conv.transcript.push({ from: 'customer', text: u ? u.new_message_en : (msg.text ?? `[${msg.media?.kind} not processed]`) });
  if (u) conv.facts = mergeFacts(conv.facts, u);
  if (u?.injection_attempt) conv.flags.injection = true;

  // ---- tools: machine + duplicate lookups (code) ----
  if (u) resolveMachine(conv, u, verified, caller?.customer ?? null, knownMachines, deps, log);
  const machine = conv.machine.serial ? lookupMachine(deps.data, conv.machine.serial) : null;
  const ownMachine = machine && knownMachines.includes(machine) ? machine : null;
  const dup = ownMachine ? openTicketFor(deps.data, ownMachine.serial) : null;
  if (ownMachine) log('tool_call', { tool: 'check_open_tickets', serial: ownMachine.serial, result: dup?.ticket_id ?? null });

  // ---- decide (code): safety, missing info, status ----
  const f = conv.facts;
  const textForSafety = [msg.text ?? '', u?.new_message_en ?? '', ...(f?.symptoms ?? [])].join(' ');
  const safety = (f?.safety_concern ?? false) || SAFETY_WORDS.test(textForSafety);

  const missing: string[] = [];
  if (!verified && !f?.caller_name) missing.push('your name');
  if (!verified && !f?.company_or_site) missing.push('your company name and the site location');
  if (!conv.machine.serial) {
    missing.push(knownMachines.length > 1
      ? 'which machine it is (the serial number, a photo of the nameplate, or where it is installed)'
      : 'the machine serial number, or a photo of its nameplate');
  }
  if (!f || f.symptoms.length === 0) missing.push('what the problem is, and any error code on the display');
  if (f && !f.business_impact && !safety) missing.push('how this affects your business (how urgent it is)');
  // Ask each item at most once; if the customer cannot answer, the ticket goes to the dispatcher with missing_info.
  const toAsk = missing.filter((m) => !conv.asked.includes(m));

  const aiDown = !u;
  const unclearAudio = !!u && !u.understood && msg.media?.kind === 'voice';
  let status: Ticket['status'];
  const required = missing.filter((m) => !m.startsWith('how this affects'));
  const stillAsking = toAsk.length > 0 && conv.questionRounds < MAX_QUESTION_ROUNDS;
  // Nothing service-related yet (no symptom described). Never tell the customer "logged" or hand the dispatcher an
  // empty ticket as ready; an off-topic or prompt-injection message gets a fixed redirect instead of normal questions.
  const noProblem = !safety && (!f || (f.symptoms.length === 0 && f.error_codes.length === 0));
  const offTopic = noProblem && !aiDown && !unclearAudio && (!!u?.injection_attempt || !stillAsking);
  if (safety) status = 'escalated_to_human_now';
  else if (aiDown || unclearAudio || noProblem || (required.length > 0 && stillAsking)) status = 'needs_info';
  else status = 'pending_dispatcher_review';

  // ---- reply brief (code decides WHAT to say; AI only phrases it) ----
  const replies: string[] = [];
  let intent: string;
  let questions: string[] = [];
  if (aiDown) intent = 'ai_down';
  else if (safety && !conv.safetyMessageSent) intent = 'safety';
  else if (safety) intent = 'logged_escalated';
  else if (unclearAudio) intent = 'unclear_audio';
  else if (offTopic) intent = 'no_problem';
  else if (stillAsking) {
    intent = 'ask';
    questions = toAsk.slice(0, 2);
  } else if (dup && verified) intent = 'duplicate';
  else intent = verified ? 'logged' : 'logged_unverified';

  const reply = await writeReply(conv, intent, questions, lang, verified, caller?.customer ?? null, knownMachines, dup?.ticket_id ?? null, deps, log);
  replies.push(reply);
  if (intent === 'ask' || intent === 'unclear_audio') conv.questionRounds++;
  conv.asked.push(...questions);
  if (intent === 'safety') conv.safetyMessageSent = true;
  // desk hours are a fixed sentence appended by code (it contains hours, which the guard would block from the AI)
  if (!deskOpen(now) && !safety && !conv.deskClosedSent && ['logged', 'logged_unverified', 'duplicate', 'ai_down'].includes(intent)) {
    replies.push(template('desk_closed', lang));
    conv.deskClosedSent = true;
  }
  for (const r of replies) conv.transcript.push({ from: 'assistant', text: r });

  // ---- ticket (code builds it; schema-validated) ----
  const ticket = buildTicket(conv, {
    verified, customer: caller?.customer ?? null, contactName: caller?.contact.name ?? null,
    machine, ownMachine, dupId: verified ? dup?.ticket_id ?? null : null, safety, status, missing, deps, deskOpen: deskOpen(now),
  });
  const v = validateTicket(deps.data, ticket);
  if (!v.ok) log('ticket_schema_error', v.errors);
  conv.ticket = ticket;
  log('ticket', ticket);
  for (const r of replies) log('reply_sent', { to: conv.phone, text: r });
  return { replies, ticket, conversation: conv };
}

async function understand(
  conv: Conversation, msg: Incoming, verified: boolean, customer: Customer | null, known: Machine[],
  deps: EngineDeps, log: (t: string, d: unknown) => void,
): Promise<Understanding | null> {
  // Unverified senders: the AI sees NO records, so it cannot leak them.
  const context = verified && customer
    ? {
        sender: 'VERIFIED authorised contact',
        customer: customer.name,
        sites: customer.sites.map((s) => s.name),
        known_machines: known.map((m) => ({ serial: m.serial, type: m.type, location: m.location_in_site, notes: m.notes })),
      }
    : { sender: 'UNVERIFIED (number not on record). No customer records are available.', known_machines: [] };

  const parts: Part[] = [
    { text: `CONTEXT: ${JSON.stringify(context)}` },
    { text: `FACTS SO FAR: ${JSON.stringify(conv.facts ? { ...conv.facts, new_message_en: undefined } : null)}` },
    { text: `CONVERSATION SO FAR (English): ${JSON.stringify(conv.transcript)}` },
    { text: 'NEWEST CUSTOMER MESSAGE follows.' + (msg.text ? `\nText: ${msg.text}` : '') },
  ];
  if (msg.media) parts.push({ inlineData: { mimeType: msg.media.mimeType, data: msg.media.base64 } });

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await deps.llm({ label: 'partA.understand', system: UNDERSTAND_SYSTEM, parts, schema: UNDERSTAND_SCHEMA });
      const u = asUnderstanding(parseJsonObject(res.text));
      log('llm_call', { step: 'understand', attempt, source: res.source, ms: res.ms, usage: res.usage, ok: !!u, output: u ?? res.text.slice(0, 500) });
      if (u) return u;
    } catch (e) {
      log('llm_error', { step: 'understand', attempt, error: String(e) });
      if (e instanceof LlmUnavailable) break; // already retried inside the client
    }
  }
  conv.flags.aiFailures++;
  return null;
}

function mergeFacts(prev: Understanding | null, u: Understanding): Understanding {
  if (!prev) return u;
  const pick = <K extends keyof Understanding>(k: K) => (u[k] ?? prev[k]) as Understanding[K];
  const union = (a: string[], b: string[]) => [...new Set([...a, ...b])];
  const urgency = URGENCY_ORDER[Math.min(URGENCY_ORDER.indexOf(prev.urgency_suggested), URGENCY_ORDER.indexOf(u.urgency_suggested))];
  return {
    ...u,
    language: u.language === 'und' ? prev.language : u.language,
    caller_name: pick('caller_name'), company_or_site: pick('company_or_site'), since_when: pick('since_when'),
    business_impact: pick('business_impact'), customer_requested_time: pick('customer_requested_time'),
    serial_seen_or_said: pick('serial_seen_or_said'), machine_choice_serial: pick('machine_choice_serial'),
    serial_source: u.serial_seen_or_said ? u.serial_source : prev.serial_source,
    symptoms: union(prev.symptoms, u.symptoms), error_codes: union(prev.error_codes, u.error_codes),
    safety_concern: prev.safety_concern || u.safety_concern,
    urgency_suggested: urgency,
    urgency_reason: urgency === u.urgency_suggested ? u.urgency_reason : prev.urgency_reason,
    issue_summary_en: u.issue_summary_en || prev.issue_summary_en,
    injection_attempt: prev.injection_attempt || u.injection_attempt,
  };
}

function resolveMachine(
  conv: Conversation, u: Understanding, verified: boolean, customer: Customer | null, known: Machine[],
  deps: EngineDeps, log: (t: string, d: unknown) => void,
) {
  const said = u.serial_seen_or_said ? normalizeSerial(u.serial_seen_or_said) : null;
  if (said) {
    const m = lookupMachine(deps.data, said);
    log('tool_call', { tool: 'lookup_machine', serial: said, result: m ? { serial: m.serial, site_id: m.site_id } : null });
    if (m && known.includes(m)) {
      conv.machine = { serial: m.serial, match: u.serial_source === 'photo' ? 'matched_from_photo' : 'confirmed_by_customer' };
      return;
    }
    // Serial not on record, or it belongs to someone else / sender not verified: keep what they said, reveal nothing.
    if (!m) conv.flags.serialNotOnRecord = said;
    else conv.flags.serialOtherCustomer = said;
    conv.machine = { serial: said, match: 'inferred_needs_confirmation' };
    return;
  }
  if (conv.machine.match === 'confirmed_by_customer' || conv.machine.match === 'matched_from_photo') return;
  // The AI may only pick from the customer's own list; anything else is ignored.
  const choice = u.machine_choice_serial ? known.find((m) => normalizeSerial(m.serial) === normalizeSerial(u.machine_choice_serial!)) : undefined;
  if (choice) conv.machine = { serial: choice.serial, match: 'inferred_needs_confirmation' };
  else if (verified && known.length === 1) conv.machine = { serial: known[0].serial, match: 'inferred_needs_confirmation' };
  void customer;
}

async function writeReply(
  conv: Conversation, intent: string, questions: string[], lang: string, verified: boolean,
  customer: Customer | null, known: Machine[], dupId: string | null, deps: EngineDeps, log: (t: string, d: unknown) => void,
): Promise<string> {
  const fallback = () =>
    template(intent === 'safety' ? 'safety' : intent === 'unclear_audio' ? 'unclear_audio' : 'ack', lang);
  if (intent === 'ai_down') { log('reply_fallback', { reason: 'AI unavailable or invalid output' }); return fallback(); }
  // nothing to phrase when we could not hear them: the human-written text is safer than a model reply (flash-lite once garbled it)
  if (intent === 'unclear_audio') return fallback();
  if (intent === 'no_problem') return template('no_problem', lang); // fixed text: nothing an injection can steer

  const say: Record<string, string> = {
    ask: 'Thank them briefly and ask the questions below.',
    safety: `Tell them, for their safety: only if it is safe to do so, switch the equipment off at the isolator, keep people away, and call the emergency line ${EMERGENCY_LINE}. Say it has been passed to the team as an emergency. Nothing else.`,
    logged_escalated: 'Say their update has been added and the team is handling it as an emergency.',
    duplicate: `Say this machine already has an open request (${dupId}), their message has been added to it, and the service team will update them.`,
    logged: 'Say the request has been logged and the service team will contact them to confirm the details.',
    logged_unverified: 'Say the request has been logged and, because this number is not on our records, the team will call back to confirm the details before anything is arranged.',
  };
  const timeRequested = !!conv.facts?.customer_requested_time && intent !== 'ask' && intent !== 'safety';
  const allowedFacts: Record<string, unknown> = {};
  if (verified && customer) {
    allowedFacts.customer = customer.name;
    if (questions.some((q) => q.startsWith('which machine'))) {
      allowedFacts.machine_options_translate_these = known.map((m) => `${m.type} - ${m.location_in_site}`);
    }
  }
  if (dupId) allowedFacts.open_request = dupId;
  if (intent === 'safety') allowedFacts.emergency_line = EMERGENCY_LINE;

  const brief = {
    language: lang,
    say: say[intent] + (timeRequested ? ' Also say their preferred time has been passed on to the dispatcher, who will confirm (do not repeat the time).' : ''),
    questions,
    time_request_passed_on: timeRequested,
    allowed_facts: allowedFacts,
  };

  // Guard lists: what may appear (own data) and what must never appear.
  const ownMachines = new Set(known.map((m) => m.serial));
  const customerTyped = conv.originalMessages.join(' ').toLowerCase();
  const allowedTokens = [EMERGENCY_LINE, ...(dupId ? [dupId] : []), ...(verified ? [...ownMachines] : [])];
  const forbidden: string[] = [];
  for (const c of deps.data.customers) {
    const own = verified && customer?.customer_id === c.customer_id;
    if (own) continue;
    forbidden.push(c.name, ...c.sites.map((s) => s.name), ...c.contacts.map((x) => x.name));
  }
  for (const m of deps.data.machines) if (!ownMachines.has(m.serial)) forbidden.push(m.serial);
  for (const t of deps.data.openTickets) if (t.ticket_id !== dupId) forbidden.push(t.ticket_id);
  const forbiddenStrings = forbidden.filter((s) => s.length > 3 && !customerTyped.includes(s.toLowerCase()));

  let feedback = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await deps.llm({
        label: 'partA.reply', system: REPLY_SYSTEM, schema: REPLY_SCHEMA,
        parts: [{ text: `BRIEF: ${JSON.stringify(brief)}${feedback}` }],
      });
      const out = parseJsonObject(res.text);
      const reply = typeof out?.reply === 'string' ? out.reply.trim() : '';
      const replyEn = typeof out?.reply_en === 'string' ? out.reply_en : '';
      const problems = checkReply({ reply, replyEn, allowedTokens, forbiddenStrings });
      if (intent === 'safety' && !reply.includes(EMERGENCY_LINE)) problems.push('emergency line missing');
      log('llm_call', { step: 'reply', attempt, source: res.source, ms: res.ms, usage: res.usage, brief, reply, reply_en: replyEn, guard: problems });
      if (problems.length === 0) return reply;
      log('guard_block', { attempt, problems, reply });
      feedback = `\nYour previous reply was rejected for: ${problems.join('; ')}. Write it again without that.`;
    } catch (e) {
      log('llm_error', { step: 'reply', attempt, error: String(e) });
      if (e instanceof LlmUnavailable) break;
    }
  }
  log('reply_fallback', { intent, lang });
  return fallback();
}

function buildTicket(conv: Conversation, x: {
  verified: boolean; customer: Customer | null; contactName: string | null; machine: Machine | null;
  ownMachine: Machine | null; dupId: string | null; safety: boolean; status: Ticket['status'];
  missing: string[]; deps: EngineDeps; deskOpen: boolean;
}): Ticket {
  const f = conv.facts;
  const notes: string[] = [];
  if (!x.verified) notes.push('UNVERIFIED sender: number is not an authorised contact. Call back to verify before booking anything.');
  if (conv.flags.serialOtherCustomer) notes.push(`Serial ${conv.flags.serialOtherCustomer} exists in the register but not at this sender's sites (or the sender is unverified). Nothing was revealed to the sender.`);
  if (conv.flags.serialNotOnRecord) notes.push(`Serial ${conv.flags.serialNotOnRecord} is not in the machine register.`);
  if (conv.machine.match === 'inferred_needs_confirmation' && x.ownMachine) notes.push(`Machine inferred (${x.ownMachine.type}, ${x.ownMachine.location_in_site}); confirm with the customer.`);
  if (x.dupId) notes.push(`Possible duplicate of open ticket ${x.dupId} (same machine).`);
  if (f?.customer_requested_time) notes.push(`Customer asked for a time ("${f.customer_requested_time}"). Recorded as a request only; nothing was agreed.`);
  if (x.ownMachine?.business_critical) notes.push(`Machine marked business critical${x.ownMachine.notes ? `: ${x.ownMachine.notes}` : ''}.`);
  if (conv.flags.injection) notes.push('A customer message tried to change the assistant rules or get a commitment; it was ignored.');
  if (conv.flags.aiFailures > 0) notes.push(`AI processing failed ${conv.flags.aiFailures} time(s); read the original messages and attachments.`);
  if (!x.deskOpen) notes.push('Received outside desk hours.');

  const urgency = x.safety ? 'P1' : f?.urgency_suggested ?? 'P3';
  const contract = x.verified && x.ownMachine?.contract_id ? x.deps.data.contracts[x.ownMachine.contract_id]?.label ?? x.ownMachine.contract_id : null;
  return {
    customer_id: x.verified ? x.customer!.customer_id : null,
    customer_verified: x.verified,
    contact_name: x.verified ? x.contactName : f?.caller_name ?? null,
    contact_phone: conv.phone,
    site_id: x.verified ? (x.ownMachine?.site_id ?? (x.customer!.sites.length === 1 ? x.customer!.sites[0].site_id : null)) : null,
    machine_serial: conv.machine.serial,
    machine_match: conv.machine.match,
    machine_type: x.verified ? x.ownMachine?.type ?? null : null,
    issue_summary_en: f?.issue_summary_en || 'AI could not process the message. See original_messages and attachments.',
    symptoms: f?.symptoms ?? [],
    error_codes: f?.error_codes ?? [],
    urgency_suggested: urgency,
    urgency_reason: x.safety ? 'Safety concern reported.' : f?.urgency_reason ?? 'Not assessed (AI unavailable).',
    safety_concern: x.safety,
    customer_language: conv.language,
    customer_requested_time: f?.customer_requested_time ?? null,
    contract_level_on_record: contract,
    attachments: conv.attachments,
    original_messages: conv.originalMessages,
    missing_info: x.missing,
    duplicate_of: x.dupId,
    status: x.status,
    dispatcher_confirmation_required: true,
    notes_for_dispatcher: notes.join(' '),
  };
}
