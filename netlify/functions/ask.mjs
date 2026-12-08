// Ask tab. The model only receives seasonForAsk's text, which drops every round
// that is not revealed. The API key stays in XAI_API_KEY and is never returned.

import { askSystemPrompt, normalizeTone } from "./ask-voice.mjs";
import { seasonForAsk } from "./season-for-ask.mjs";

// Cheapest current Grok that doesn't spend output tokens on hidden reasoning.
// Same token price as grok-4.3. Override with XAI_MODEL.
export const DEFAULT_MODEL = "grok-4.20-0309-non-reasoning";
const XAI_URL = "https://api.x.ai/v1/chat/completions";
const MAX_OUTPUT_TOKENS = 600;
const TZ = "America/Los_Angeles";

export function askKey() {
  return String(process.env.XAI_API_KEY || "").trim();
}

export function askModel() {
  const raw = String(process.env.XAI_MODEL || "").trim();
  return /^[\w.-]{1,80}$/.test(raw) ? raw : DEFAULT_MODEL;
}

export function askLimit() {
  const n = parseInt(process.env.ASK_DAILY_LIMIT, 10);
  if (!Number.isFinite(n) || n <= 0) return 20;
  return Math.min(200, n);
}

export function pacificDate(ms = Date.now()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
}

function sanitizeHistory(history) {
  if (!Array.isArray(history)) return [];
  const out = [];
  for (const item of history.slice(-8)) {
    if (!item || (item.role !== "user" && item.role !== "assistant")) continue;
    const content = String(item.content || "").trim().slice(0, 500);
    if (content) out.push({ role: item.role, content });
  }
  return out;
}

async function visibleRecords(s, listJSON) {
  const rounds = (await listJSON(s, "rounds/")).map(([, round]) => round);
  const guesses = {};
  const notes = {};
  const ml = {};
  for (const [, guess] of await listJSON(s, "guesses/")) {
    const round = rounds.find(item => item.id === guess?.roundId);
    if (!round || round.status !== "revealed" || !round.answers) continue;
    if (!guess.player) continue;
    (guesses[round.id] ||= {})[guess.player] = guess.picks || {};
    if (guess.notes && Object.keys(guess.notes).length) (notes[round.id] ||= {})[guess.player] = guess.notes;
  }
  for (const [key, value] of await listJSON(s, "ml/")) {
    const id = key.slice("ml/".length);
    const round = rounds.find(item => item.id === id);
    if (!round || round.status !== "revealed" || !round.answers || !value) continue;
    ml[id] = value;
  }
  return { rounds, guesses, notes, ml };
}

async function bumpUsage(s, key, limit) {
  const cur = (await s.get(key, { type: "json" })) || { count: 0 };
  if ((cur.count || 0) >= limit) return null;
  const count = (cur.count || 0) + 1;
  await s.setJSON(key, { count, at: Date.now() });
  return count;
}

async function refundUsage(s, key) {
  const cur = await s.get(key, { type: "json" });
  if (cur && cur.count > 0) await s.setJSON(key, { ...cur, count: cur.count - 1 });
}

export async function handleAsk({ s, body, ownsName, enc, listJSON, json, fail, fetchImpl }) {
  if (!askKey()) return json({ configured: false });

  const player = String(body?.player || "");
  const claim = await ownsName(s, player, body?.token);
  if (!claim) return fail("Pick your name on the Play tab and enter your PIN. Then open Ask again.", 403);

  const limit = askLimit();
  const usageKey = `ask-usage/${enc(player)}/${pacificDate()}`;
  const used = ((await s.get(usageKey, { type: "json" })) || {}).count || 0;
  const message = String(body?.message || "").trim().slice(0, 500);
  if (!message) return json({ configured: true, remaining: Math.max(0, limit - used), limit });
  if (used >= limit) {
    return fail(`You've used today's ${limit} questions. They reset overnight, Pacific time.`, 429);
  }

  const taken = await bumpUsage(s, usageKey, limit);
  if (taken == null) return fail(`You've used today's ${limit} questions. They reset overnight, Pacific time.`, 429);

  const { rounds, guesses, notes, ml } = await visibleRecords(s, listJSON);
  const season = seasonForAsk({ rounds, guesses, notes, ml, asker: player });
  const tone = normalizeTone(body?.tone);
  const messages = [
    { role: "system", content: askSystemPrompt({ tone, asker: player, season }) },
    ...sanitizeHistory(body?.history),
    { role: "user", content: message },
  ];
  const call = fetchImpl || globalThis.fetch;
  try {
    const res = await call(XAI_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${askKey()}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: askModel(),
        messages,
        max_tokens: MAX_OUTPUT_TOKENS,
        temperature: tone === "clean" ? 0.7 : 0.9,
        stream: false,
      }),
      signal: AbortSignal.timeout(20000),
    });
    const data = await res.json().catch(() => ({}));
    const reply = String(data?.choices?.[0]?.message?.content || "").trim();
    if (!res.ok || !reply) {
      await refundUsage(s, usageKey);
      return fail("The bot couldn't answer just now. Try again in a moment.", 502);
    }
    return json({
      configured: true,
      reply: reply.slice(0, 1200),
      remaining: Math.max(0, limit - taken),
      limit,
      tone,
    });
  } catch (err) {
    try { await refundUsage(s, usageKey); } catch {}
    console.error("ask failed", err && err.message);
    return fail("The bot couldn't answer just now. Try again in a moment.", 502);
  }
}
