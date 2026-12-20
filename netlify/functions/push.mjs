// Web push (opt-in notifications). Subscriptions live in the site's own "game" Blobs store,
// so each league site keeps its own list. Nothing here sends unless the VAPID keys are set.
//
// Keys in the store:
//   push/<sha256(endpoint) 0..32>     {endpoint, keys:{p256dh, auth}, player|null, at}
//
// Uses the "web-push" package (VAPID signing + payload encryption).

import { createHash } from "node:crypto";
import * as webpush from "web-push";

const hash = s => createHash("sha256").update(String(s)).digest("hex");
export const subKey = endpoint => "push/" + hash(endpoint).slice(0, 32);

export function vapidConfig() {
  const publicKey = String(process.env.VAPID_PUBLIC_KEY || "").trim();
  const privateKey = String(process.env.VAPID_PRIVATE_KEY || "").trim();
  const subject = String(process.env.VAPID_SUBJECT || "mailto:whose-song-is-it@example.com").trim();
  return publicKey && privateKey ? { publicKey, privateKey, subject } : null;
}

const b64url = s => typeof s === "string" && /^[A-Za-z0-9_-]{8,200}={0,2}$/.test(s);

// Returns a cleaned subscription or null. Only https push-service endpoints are accepted.
export function cleanSubscription(raw) {
  if (!raw || typeof raw !== "object") return null;
  const endpoint = String(raw.endpoint || "");
  let url;
  try { url = new URL(endpoint); } catch { return null; }
  if (url.protocol !== "https:" || endpoint.length > 1024) return null;
  const p256dh = raw.keys?.p256dh, auth = raw.keys?.auth;
  if (!b64url(p256dh) || !b64url(auth)) return null;
  return { endpoint, keys: { p256dh: String(p256dh), auth: String(auth) } };
}

export function pushMessages(kind, round) {
  const title = "Whose Song Is It?";
  if (kind === "open") return { title, body: `Guessing is open for ${round.title} — who submitted what?`, tag: `open-${round.id}`, url: "/" };
  if (kind === "revealed") return { title, body: `${round.title} results are in.`, tag: `revealed-${round.id}`, url: "/#leaderboard" };
  return { title, body: "Test notification: push is working on this device.", tag: "test", url: "/" };
}

// Which notification, if any, a host save of a round should send.
// prev is the stored round before the save (null for a new round), next is the saved round.
export function pushTransition(prev, next) {
  if (!next) return null;
  if (next.status === "revealed") return !prev || prev.status !== "revealed" ? "revealed" : null;
  // Guessing opened: a new round that is open for guessing, or a revealed round reopened.
  if (!prev) return closedForPush(next) ? null : "open";
  if (prev.status === "revealed") return closedForPush(next) ? null : "open";
  return null;
}
function closedForPush(r, now = Date.now()) {
  if (r.closedAt) return true;
  if (r.guessDeadline && now >= Date.parse(r.guessDeadline)) return true;
  return false;
}

// Sends one payload to every subscription on this site. Removes subscriptions the push
// service says are gone (404/410). Never throws.
// Tests replace the network call. Live sends go through web-push.
let sendOverride = null;
export function __setSendForTests(fn) { sendOverride = fn; }

export async function sendPush(s, payload, { sendImpl = sendOverride } = {}) {
  const cfg = vapidConfig();
  const out = { sent: 0, removed: 0, failed: 0, total: 0, configured: !!cfg };
  if (!cfg) return out;
  let subs = [];
  try {
    const { blobs } = await s.list({ prefix: "push/" });
    subs = (await Promise.all(blobs.map(async b => [b.key, await s.get(b.key, { type: "json" })]))).filter(([, v]) => v && v.endpoint);
  } catch { return out; }
  out.total = subs.length;
  const body = JSON.stringify(payload);
  await Promise.all(subs.map(async ([key, sub]) => {
    try {
      if (sendImpl) await sendImpl(sub, body);
      else await webpush.sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, body, {
        vapidDetails: cfg, TTL: 60 * 60 * 24, timeout: 8000, urgency: "high",
      });
      out.sent++;
    } catch (err) {
      const code = Number(err?.statusCode);
      if (code === 404 || code === 410) { try { await s.delete(key); } catch {} out.removed++; }
      else out.failed++;
    }
  }));
  return out;
}
