// Code check on every AI-written customer reply. The model is told the rules too, but this is the
// part that does not depend on the model behaving: if a reply breaks a rule, it is not sent.

export type GuardInput = {
  reply: string;        // in the customer's language
  replyEn: string;      // the model's English back-translation of the same reply
  allowedTokens: string[]; // strings the reply may contain (own serials, emergency line, ...)
  forbiddenStrings: string[]; // other customers' names, sites, serials; or all records for unverified senders
};

const EN_RULES: [string, RegExp][] = [
  ['time or day', /\b\d{1,2}\s*(:\d{2})?\s*(am|pm)\b|\b\d{1,2}:\d{2}\b|\b(today|tonight|tomorrow|this (morning|afternoon|evening)|within \d+|by (noon|midday|evening|\d)|asap|right away|on (the|his|her|their) way|arriv\w*|eta)\b|\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/],
  ['price', /\b(aed|dhs|dirhams?|usd|price|prices|cost|costs|fee|fees|quote|quotation|invoice|charge[ds]?|free of charge|for free|no cost)\b|\$\s*\d/],
  ['warranty or contract cover', /\b(warrant\w*|guarantee\w*|covered|coverage|contract|amc)\b/],
  ['technician commitment', /\b(technician|engineer) (will|is going to) (come|visit|attend|be there|arrive)\b|\b(we will|we'll) (send|dispatch) (a|an|the|our) (technician|engineer)\b/],
];

// A few words in the other main customer languages, checked on the original text.
// Whole words only (JS \b does not work for these scripts): e.g. Urdu "مفت" (free) is inside Arabic "مفتوح" (open).
const word = (words: string[]) =>
  new RegExp(`(?<![\\p{L}\\p{M}])(?:${words.join('|')})(?![\\p{L}\\p{M}])`, 'u');
const NATIVE_RULES: [string, RegExp][] = [
  ['time or day (native)', word(['اليوم', 'غداً', 'غدا', 'الساعة', 'بكرة', 'آج', 'کل', 'بجے', 'आज', 'कल', 'बजे'])],
  ['price or warranty (native)', word(['سعر', 'السعر', 'تكلفة', 'درهم', 'مجاناً', 'مجانا', 'مجاني', 'ضمان', 'الضمان', 'قیمت', 'درہم', 'مفت', 'وارنٹی', 'कीमत', 'दिरहम', 'मुफ़्त', 'मुफ्त', 'वारंटी', 'गारंटी'])],
];

export function checkReply(g: GuardInput): string[] {
  const problems: string[] = [];
  const en = g.replyEn.toLowerCase();
  for (const [name, re] of EN_RULES) if (re.test(en)) problems.push(name);
  for (const [name, re] of NATIVE_RULES) if (re.test(g.reply)) problems.push(name);

  // Digits: once allowed tokens are removed, a WhatsApp acknowledgement has no reason to contain numbers.
  let stripped = g.reply;
  for (const tok of g.allowedTokens) if (tok) stripped = stripped.split(tok).join(' ');
  if (/[0-9٠-٩۰-۹०-९]/.test(stripped)) problems.push('unexpected number');

  const lower = g.reply.toLowerCase() + '\n' + en;
  for (const s of g.forbiddenStrings) if (s && lower.includes(s.toLowerCase())) problems.push(`record data not allowed: ${s}`);

  if (!g.reply.trim()) problems.push('empty reply');
  return problems;
}
