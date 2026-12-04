// Gemini client with three modes:
//   live   - call the API
//   record - call the API and save each response under replay/
//   replay - answer from replay/ only (no API key needed); a missing recording counts as "AI down"
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from './paths.ts';

export type Part = { text: string } | { inlineData: { mimeType: string; data: string } };

export type LlmRequest = {
  label: string; // e.g. "partA.understand"; part of the replay key
  system: string;
  parts: Part[];
  schema: object; // Gemini responseSchema (JSON output is always requested)
};

export type LlmUsage = { inputTokens: number; outputTokens: number };
export type LlmResult = { text: string; source: 'live' | 'replay'; usage: LlmUsage | null; ms: number };
export type LlmFn = (req: LlmRequest) => Promise<LlmResult>;

export class LlmUnavailable extends Error {}

const REPLAY_DIR = join(ROOT, 'replay');

export function replayKey(req: LlmRequest): string {
  // The model name is left out on purpose so recordings keep working if the model is changed.
  return createHash('sha256')
    .update(JSON.stringify([req.label, req.system, req.parts, req.schema]))
    .digest('hex')
    .slice(0, 24);
}

export function llmMode(): 'live' | 'record' | 'replay' {
  const m = process.env.LLM_MODE?.trim();
  if (m === 'live' || m === 'record' || m === 'replay') return m;
  return process.env.GEMINI_API_KEY ? 'live' : 'replay';
}

export function makeGemini(): LlmFn {
  const mode = llmMode();
  const key = process.env.GEMINI_API_KEY ?? '';
  const model = process.env.GEMINI_MODEL?.trim() || 'gemini-3.5-flash-lite';
  if (mode !== 'replay' && !key) throw new Error(`LLM_MODE=${mode} needs GEMINI_API_KEY`);

  return async (req) => {
    const id = replayKey(req);
    const file = join(REPLAY_DIR, `${req.label}.${id}.json`);
    const started = Date.now();

    if (mode === 'replay') {
      if (!existsSync(file)) throw new LlmUnavailable(`no recording for ${req.label} (${id})`);
      const saved = JSON.parse(readFileSync(file, 'utf8'));
      return { text: saved.text, source: 'replay', usage: saved.usage ?? null, ms: 0 };
    }

    const body = {
      systemInstruction: { parts: [{ text: req.system }] },
      contents: [{ role: 'user', parts: req.parts }],
      generationConfig: { temperature: 0.2, responseMimeType: 'application/json', responseSchema: req.schema },
    };
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

    let lastError = '';
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(45_000),
        });
        if (!res.ok) {
          lastError = `HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`;
          if (res.status === 429 || res.status >= 500) { await sleep(attempt * 2000); continue; } // overload: back off
          break; // 4xx other than 429 will not get better on retry
        }
        const json: any = await res.json();
        const text: string | undefined = json?.candidates?.[0]?.content?.parts
          ?.map((p: any) => p.text ?? '').join('');
        if (!text) { lastError = `empty response (${json?.candidates?.[0]?.finishReason ?? 'no candidate'})`; continue; }
        const usage = json.usageMetadata
          ? { inputTokens: json.usageMetadata.promptTokenCount ?? 0,
              outputTokens: (json.usageMetadata.candidatesTokenCount ?? 0) + (json.usageMetadata.thoughtsTokenCount ?? 0) }
          : null;
        if (mode === 'record') {
          mkdirSync(REPLAY_DIR, { recursive: true });
          writeFileSync(file, JSON.stringify({ label: req.label, model, text, usage }, null, 2));
        }
        return { text, source: 'live', usage, ms: Date.now() - started };
      } catch (e) {
        lastError = String(e);
      }
    }
    throw new LlmUnavailable(lastError);
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Parse model JSON; returns null for anything that is not a JSON object ("rubbish"). */
export function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}
