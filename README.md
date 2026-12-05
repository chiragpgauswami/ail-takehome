# AIL-2611 take-home: WhatsApp service-ticket assistant (Part A) and morning triage (Part B)

TypeScript on Node 22.18+ (runs `.ts` files directly, no build step). One runtime dependency (`ajv`, for the ticket JSON schema).
AI: Google Gemini (`gemini-3.5-flash-lite`) over plain REST.

**No API key? Everything still runs.** Recorded model answers are in `replay/`, and without a key the code uses them ("replay mode").
The 7 visible scenarios, our 2 extra guardrail scenarios and Part B replay exactly. A new message that was never recorded acts like an AI outage, so you can see the fallback path.

## Run it (5 commands)

```bash
npm install
cp .env.example .env          # optional: add GEMINI_API_KEY for live AI; leave empty for replay mode
npm run scenarios             # Part A: runs all 7 scenarios, tickets go to the dispatcher queue
npm run web                   # UI: customer chat at http://localhost:3000, admin panel at /admin
npm run triage && npm run review   # Part B: morning summary, then approve / edit / reject each work order
```

Tests: `npm test` (23 tests, no network, a fake model). Type check: `npm run typecheck`.

More options:
- `npm run scenarios -- path/to/your_scenarios.json` runs any file in the same format as `scenarios_visible.json`. Add `--interactive` to answer the assistant's questions yourself (needs a key for messages that were not recorded).
- `npm run scenarios -- scenarios/extra_scenarios.json` runs our guardrail scenarios (burning smell + prompt injection, a time and price request).
- Web UI: the chat (`/`) sends text, photos, recorded voice notes (converted to WAV in the browser) and has a test-scenario button (S1-S7, X1-X2). The admin panel (`/admin`) has the dispatcher queue (pick a time, approve), Part B triage (re-run, review work orders) and monitoring (AI calls, latency, tokens and cost, guard blocks, fallbacks), read from the `runs/` logs.
- `npm run dispatcher -- list`, `... show WA-xxxxxx`, `... approve WA-xxxxxx --time "Mon 30 Nov 14:00-16:00" --by "Name" [--callback-done]`
- `npm run triage -- path/to/another_night` re-runs Part B on another night's files (same columns). `--no-ai` skips the AI wording step.
- `npm run review -- list | approve WO-01 --by Name | reject WO-03 --by Name --reason "..." | edit WO-02 --by Name --text "..."`

Environment (`.env.example`): `GEMINI_API_KEY`, `GEMINI_MODEL` (default `gemini-3.5-flash-lite`), `LLM_MODE` = `live` | `record` | `replay` (default: live with a key, else replay).

## Where things are

| | |
|---|---|
| `src/partA/engine.ts` | One conversation turn: verify sender, AI "understand" step, machine/duplicate lookups, decide what to ask, AI "reply" step, guard, ticket |
| `src/partA/prompts.ts` | The two prompts and the JSON shape the model must return |
| `src/partA/guard.ts` | Code check on every AI reply before it is sent |
| `src/partA/server.ts`, `src/partA/web/` | Web chat and admin panel over the same functions the CLIs use |
| `src/partA/store.ts` | Queue, outbox, and `approveVisit`: the only path that can tell a customer a time |
| `src/partB/analyze.ts` | Per-meter money estimate (plain code) |
| `src/partB/group.ts` | Root-cause grouping with evidence |
| `src/partB/workorders.ts` | Work-order drafts, AI wording + fact check, review rules |
| `runs/` | One JSONL log per conversation / triage run (messages, AI calls, tool calls, guard blocks, final ticket) |
| `out/partB/<night>/` | `morning_summary.md`, `groups.json`, `work_orders.json` |
| `docs/` | One-page write-up and the Part B design note |

## Design choices

**AI for language, code for facts and decisions.** In Part A the model does what only a model can do: read Arabic, Hindi, Urdu or English text, transcribe voice notes, read nameplates and alarm screens, and phrase short replies. Everything with a rule behind it is code: who is verified, which machine (the model may only pick from the customer's own list), duplicates, safety escalation, what to ask next (each item at most once), the ticket JSON (validated against `ticket_schema.json`), desk hours.

**Two model calls per message, on purpose.** "Understand" returns English facts and never talks to the customer. "Reply" only sees a brief that code wrote (say X, ask Y and Z) plus the facts it is allowed to mention. An unverified sender's records are never in any prompt, so they cannot leak.

**The guard does not trust the model.** Every AI reply is checked in code before sending: times, days, prices, warranty and contract words (English back-translation plus key words in Arabic, Hindi and Urdu), unexpected numbers, other customers' names, sites and serials. A failing reply is re-asked once with the reason, then replaced by a fixed human-written message in the customer's language. Customer-requested times are stored verbatim in `customer_requested_time` and the reply only says it was passed on.

**Human in charge.** Tickets land as `pending_dispatcher_review`, `needs_info` or `escalated_to_human_now`. Only `approveVisit` (admin panel or command) sends a time, using a fixed template, and it refuses an unverified sender until the dispatcher ticks "callback done". In Part B nothing is sent; work orders stay drafts until a named reviewer approves, edits (original kept) or rejects (reason required).

**Failure handling.** Model down, timeout, overload (retried with backoff) or rubbish output: the customer gets a fixed safe message in their language (guessed from the script), and the ticket still reaches the dispatcher with the raw messages and a note. Unclear voice note: asks to type or resend. Unknown number: collects name and site, reveals nothing, flags for callback.

**Part B: code does the arithmetic, AI only writes words.** Grouping and AED are computed in code with stated assumptions, and every group carries its evidence. The model gets one call per night to turn the facts into plain-English work orders and a headline. Every meter ID and number in its text must appear in the facts, or the text is thrown away and the template wording is kept. (In the recorded run all 14 work orders passed; the headline was rejected because it named a building that was not in its facts, so the code headline was used.)

## What is mocked, and known limits

- WhatsApp is simulated (web page + outbox file). Files are a stand-in for a database; one open conversation per phone number.
- Language support beyond the fixed fallback templates (en, ar, hi, ur) depends on the model; other languages fall back to English for the fixed messages.
- The guard's native-language word lists are short. It relies on the model's English back-translation for the rest, which a model could get wrong. The digit and record-data checks do not depend on the model.
- Model quality: in one early run the flash-lite model produced a reply with garbled Urdu words. The guard cannot judge fluency. A stronger model for the reply step is the easy upgrade.
- Desk hours are Dubai time with a fixed UTC+4 offset; no public holidays.
- Part B: "so far" uses the per-night estimate times nights in a row, also for nights before the 14-night window. T3/F2 plant energy waste is not priced. The E3 "same ratio" group is a hypothesis (low confidence).
- Free-tier Gemini keys may be used by Google to improve its products. Use a paid key for real customer data.

## Connecting the real WhatsApp API

Register a WhatsApp Business number on the Meta Cloud API. Point its webhook at a small HTTPS endpoint that verifies the `X-Hub-Signature-256`, de-duplicates by message id, downloads voice and image media by media id, and calls the same `customerSays(phone, message)` used here. Replace `send()` in `store.ts` with a call to the Cloud API `/messages` endpoint. Replies inside the 24-hour customer-service window are free-form; the dispatcher confirmation sent later uses an approved utility template.
