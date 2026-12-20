import assert from "node:assert/strict";
import { describe, test, beforeEach } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import api, { __setStoreForTests } from "../netlify/functions/api.mjs";
import { pushTransition, pushMessages, cleanSubscription, subKey, __setSendForTests } from "../netlify/functions/push.mjs";
import { memoryStore } from "./memory-store.mjs";
import * as webpush from "web-push";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let store = memoryStore();
__setStoreForTests(() => store);
const ctx = { site: { name: "test-league" } };
const HOST = "test-host";
const keys = webpush.generateVAPIDKeys();

async function post(p, body) {
  const res = await api(new Request("https://test-league.example/api/" + p, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}),
  }), ctx);
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

const round = (over = {}) => ({
  id: "r1", title: "Cover songs", prompt: "", players: ["Ada", "Bea"],
  songs: [{ id: "s1", title: "One", artist: "A" }, { id: "s2", title: "Two", artist: "B" }],
  perPlayer: 1, status: "open", guessDeadline: null, closedAt: null, ...over,
});
const sub = (n, host = "fcm.googleapis.com") => ({
  endpoint: `https://${host}/send/abc${n}`,
  keys: { p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM", auth: "tBHItJI5svbpez7KI4CCXg" },
});

// Capture outgoing pushes instead of contacting a push service.
let sent = [], failWith = {};
const realFetch = globalThis.fetch;

describe("push transitions", () => {
  const open = { status: "open" }, revealed = { status: "revealed" };
  test("new open round notifies guessing opened", () => assert.equal(pushTransition(null, open), "open"));
  test("new revealed round notifies results", () => assert.equal(pushTransition(null, revealed), "revealed"));
  test("open -> revealed notifies results", () => assert.equal(pushTransition(open, revealed), "revealed"));
  test("repeated saves don't notify again", () => {
    assert.equal(pushTransition(open, open), null);
    assert.equal(pushTransition(revealed, revealed), null);
  });
  test("revealed -> open notifies guessing opened again", () => assert.equal(pushTransition(revealed, open), "open"));
  test("a round saved already closed doesn't say guessing is open", () => {
    assert.equal(pushTransition(null, { status: "open", closedAt: "2026-01-01T00:00:00Z" }), null);
  });
  test("copy", () => {
    assert.equal(pushMessages("open", { id: "x", title: "Round 7" }).body, "Guessing is open for Round 7 — who submitted what?");
    assert.equal(pushMessages("revealed", { id: "x", title: "Round 7" }).body, "Round 7 results are in.");
  });
  test("subscription validation", () => {
    assert.ok(cleanSubscription(sub(1)));
    assert.equal(cleanSubscription({ endpoint: "http://x/y", keys: sub(1).keys }), null);
    assert.equal(cleanSubscription({ endpoint: "https://x/y" }), null);
    assert.equal(cleanSubscription(null), null);
  });
});

describe("push endpoints and sends", { concurrency: 1 }, () => {
  beforeEach(async () => {
    store = memoryStore();
    process.env.VAPID_PUBLIC_KEY = keys.publicKey;
    process.env.VAPID_PRIVATE_KEY = keys.privateKey;
    sent = []; failWith = {};
    __setSendForTests(async (sub, body) => {
      sent.push({ url: sub.endpoint, body: JSON.parse(body) });
      const code = failWith[sub.endpoint];
      if (code) throw Object.assign(new Error("push failed"), { statusCode: code });
    });
    await post("host/login", { code: HOST });
  });

  test("public key endpoint, subscribe and unsubscribe", async () => {
    const k = await post("push/key");
    assert.equal(k.data.configured, true);
    assert.equal(k.data.publicKey, keys.publicKey);
    assert.equal((await post("push/subscribe", { subscription: sub(1) })).status, 200);
    assert.ok(await store.get(subKey(sub(1).endpoint)));
    assert.equal((await post("push/subscribe", { subscription: { endpoint: "nope" } })).status, 400);
    await post("push/unsubscribe", { endpoint: sub(1).endpoint });
    assert.equal(await store.get(subKey(sub(1).endpoint)), null);
  });

  test("subscribe records the player only when the device owns the name", async () => {
    await post("claim", { player: "Ada", token: "a".repeat(32), pin: "1234" });
    await post("push/subscribe", { subscription: sub(1), player: "Ada", token: "a".repeat(32) });
    await post("push/subscribe", { subscription: sub(2), player: "Ada", token: "z".repeat(32) });
    assert.equal((await store.get(subKey(sub(1).endpoint), { type: "json" })).player, "Ada");
    assert.equal((await store.get(subKey(sub(2).endpoint), { type: "json" })).player, null);
  });

  test("opening and revealing a round each send once", async () => {
    await post("push/subscribe", { subscription: sub(1) });
    await post("push/subscribe", { subscription: sub(2) });
    let r = await post("host/round", { code: HOST, round: round() });
    assert.equal(r.data.push.kind, "open");
    assert.equal(r.data.push.sent, 2);
    assert.equal(sent.length, 2);
    assert.equal(sent[0].body.body, "Guessing is open for Cover songs — who submitted what?");

    sent = [];
    r = await post("host/round", { code: HOST, round: round({ prompt: "edited" }) });
    assert.equal(r.data.push, undefined);
    assert.equal(sent.length, 0);

    r = await post("host/round", { code: HOST, round: round({ status: "revealed", answers: { s1: "Ada", s2: "Bea" } }) });
    assert.equal(r.data.push.kind, "revealed");
    assert.equal(sent.length, 2);

    sent = [];
    r = await post("host/round", { code: HOST, round: round({ status: "revealed", answers: { s1: "Ada", s2: "Bea" } }) });
    assert.equal(r.data.push, undefined);
    assert.equal(sent.length, 0);
  });

  test("gone subscriptions (410) are removed; other failures don't break the host save", async () => {
    await post("push/subscribe", { subscription: sub(1) });
    await post("push/subscribe", { subscription: sub(2) });
    failWith[sub(2).endpoint] = 410;
    let r = await post("host/round", { code: HOST, round: round() });
    assert.equal(r.status, 200);
    assert.equal(r.data.push.sent, 1);
    assert.equal(r.data.push.removed, 1);
    assert.equal(await store.get(subKey(sub(2).endpoint)), null);

    failWith[sub(1).endpoint] = 500;
    r = await post("host/round", { code: HOST, round: round({ status: "revealed", answers: { s1: "Ada", s2: "Bea" } }) });
    assert.equal(r.status, 200);
    assert.equal(r.data.ok, true);
    assert.equal(r.data.push.failed, 1);
    assert.ok(await store.get(subKey(sub(1).endpoint)));
  });

  test("host test endpoint needs the host code and changes no round", async () => {
    await post("push/subscribe", { subscription: sub(1) });
    assert.equal((await post("host/push-test", { code: "wrong" })).status, 403);
    const r = await post("host/push-test", { code: HOST });
    assert.equal(r.status, 200);
    assert.equal(r.data.sent, 1);
    assert.equal((await store.list({ prefix: "rounds/" })).blobs.length, 0);
  });

  test("without VAPID keys nothing is sent and subscribing is refused", async () => {
    delete process.env.VAPID_PUBLIC_KEY;
    assert.equal((await post("push/key")).data.configured, false);
    assert.equal((await post("push/subscribe", { subscription: sub(1) })).status, 503);
    const r = await post("host/round", { code: HOST, round: round() });
    assert.equal(r.status, 200);
    assert.equal(r.data.push.configured, false);
    assert.equal(sent.length, 0);
  });
});

describe("service worker and UI", () => {
  const sw = fs.readFileSync(path.join(root, "public/sw.js"), "utf8");
  const html = fs.readFileSync(path.join(root, "public/index.html"), "utf8");
  test("service worker handles push, clicks, and skips API caching", () => {
    assert.match(sw, /addEventListener\("push"/);
    assert.match(sw, /addEventListener\("notificationclick"/);
    assert.match(sw, /skipWaiting/);
    assert.match(sw, /clients\.claim/);
    assert.match(sw, /startsWith\("\/api\/"\)/);
  });
  test("UI has the enable button and iPhone Home Screen guidance; permission only on tap", () => {
    assert.match(html, /Enable notifications/);
    assert.match(html, /Turn off notifications/);
    assert.match(html, /Add to Home Screen/);
    assert.match(html, /id="push-on"/);
    // requestPermission appears only inside enablePush, which runs from the button click.
    assert.equal((html.match(/Notification\.requestPermission/g) || []).length, 1);
  });
  test("Ask modes untouched", () => {
    const voice = fs.readFileSync(path.join(root, "netlify/functions/ask-voice.mjs"), "utf8");
    assert.match(voice, /unhinged/);
  });
});
