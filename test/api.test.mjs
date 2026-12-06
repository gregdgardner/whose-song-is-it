import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import api, { __setStoreForTests } from "../netlify/functions/api.mjs";
import { memoryStore } from "./memory-store.mjs";

const store = memoryStore();
__setStoreForTests(() => store);
const ctx = { site: { name: "test-league" } };
const HOST = "test-host";
const ADA = "a".repeat(32);
const ADA2 = "c".repeat(32);
const BEA = "b".repeat(32);

const round = {
  id: "r1",
  title: "Test round",
  prompt: "Go fast",
  players: ["Ada", "Bea", "Cal"],
  songs: [
    { id: "s1", title: "Song One", artist: "A" },
    { id: "s2", title: "Song Two", artist: "B" },
    { id: "s3", title: "Song Three", artist: "C" },
  ],
  perPlayer: 1,
  status: "open",
  guessDeadline: new Date(Date.now() + 3 * 86400000).toISOString(),
  closedAt: null,
};

async function post(path, body) {
  const req = new Request("https://test-league.example/api/" + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  const res = await api(req, ctx);
  let data = {};
  try { data = await res.json(); } catch { data = {}; }
  return { status: res.status, data };
}

describe("guess drafts", { concurrency: 1 }, () => {
  const origFetch = globalThis.fetch;
  let hooks = [];

  after(() => {
    globalThis.fetch = origFetch;
    delete process.env.GUESS_WEBHOOK_URL;
    delete process.env.GUESS_WEBHOOK_AUTH;
  });

  test("a draft is saved, restored, and hidden from everyone else", async () => {
    assert.equal((await post("host/login", { code: HOST })).data.created, true);
    assert.equal((await post("host/round", { code: HOST, round })).status, 200);
    assert.equal((await post("claim", { player: "Ada", token: ADA, pin: "1234" })).status, 200);

    const saved = await post("draft", {
      player: "Ada", token: ADA, roundId: "r1",
      picks: { s1: "Bea" }, notes: { s1: "  sounds like Bea  " }, clientAt: Date.now(),
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.data.ok, true);
    assert.equal(saved.data.ignored, undefined);

    const mine = await post("state", { player: "Ada", token: ADA });
    assert.equal(mine.status, 200);
    assert.deepEqual(mine.data.drafts.r1.picks, { s1: "Bea" });
    assert.deepEqual(mine.data.drafts.r1.notes, { s1: "sounds like Bea" });
    assert.equal(mine.data.guesses.r1, undefined);
    assert.equal(mine.data.started.r1, undefined);
    assert.equal(store.keys().some(k => k.startsWith("guesses/")), false);

    // A name that isn't signed in, and a different player, don't receive the draft.
    const anon = await post("state", { player: "Ada", token: "nope-nope-nope-nope" });
    assert.equal(anon.data.me, null);
    assert.deepEqual(anon.data.drafts, {});
    assert.equal((await post("claim", { player: "Bea", token: BEA, pin: "5678" })).status, 200);
    const bea = await post("state", { player: "Bea", token: BEA });
    assert.equal(bea.data.drafts.r1, undefined);
    assert.equal(bea.data.started.r1, undefined);

    // Another device joins Ada with the PIN and gets the same draft.
    assert.equal((await post("claim", { player: "Ada", token: ADA2, pin: "1234" })).status, 200);
    const otherDevice = await post("state", { player: "Ada", token: ADA2 });
    assert.deepEqual(otherDevice.data.drafts.r1.picks, { s1: "Bea" });
    assert.deepEqual(otherDevice.data.drafts.r1.notes, { s1: "sounds like Bea" });

    // An older save must not wipe a newer one.
    const stale = await post("draft", {
      player: "Ada", token: ADA, roundId: "r1",
      picks: { s1: "Cal" }, clientAt: Date.now() - 60_000, notes: {},
    });
    assert.equal(stale.data.ignored, true);
    assert.equal(stale.data.reason, "stale");
    const still = await post("state", { player: "Ada", token: ADA2 });
    assert.deepEqual(still.data.drafts.r1.picks, { s1: "Bea" });
  });

  test("submitting counts, a draft does not, and the webhook stays submission-only", async () => {
    hooks = [];
    globalThis.fetch = async (url, opts) => {
      hooks.push({ url: String(url), body: JSON.parse(opts.body), auth: opts.headers.Authorization });
      return new Response("ok");
    };
    process.env.GUESS_WEBHOOK_URL = "https://example.test/hook";
    process.env.GUESS_WEBHOOK_AUTH = "secret";

    const draft = await post("draft", {
      player: "Bea", token: BEA, roundId: "r1",
      picks: { s2: "Cal" }, notes: {}, clientAt: Date.now(),
    });
    assert.equal(draft.status, 200);
    assert.equal(hooks.length, 0, "a draft must not notify");

    const before = await post("state", { player: "Ada", token: ADA });
    assert.equal(before.data.started.r1, undefined);

    const submitted = await post("guess", {
      player: "Ada", token: ADA, roundId: "r1",
      picks: { s1: "Bea", s2: "Cal" }, notes: { s1: "sounds like Bea" },
      draftClientAt: Date.now(),
    });
    assert.equal(submitted.status, 200);
    assert.equal(submitted.data.ok, true);
    assert.ok(submitted.data.at > 0);
    assert.equal(hooks.length, 1);
    assert.equal(hooks[0].auth, "secret");
    assert.equal(hooks[0].body.event, "guess_submitted");
    assert.equal(hooks[0].body.player, "Ada");
    assert.equal(hooks[0].body.roundId, "r1");
    assert.equal(hooks[0].body.songsGuessed, 2);
    assert.equal(hooks[0].body.firstSubmit, true);
    assert.equal(hooks[0].body.submittedCount, 1);
    assert.equal(hooks[0].body.picks, undefined);
    assert.equal(hooks[0].body.notes, undefined);

    const after = await post("state", { player: "Ada", token: ADA });
    assert.equal(after.data.started.r1, 1);
    assert.deepEqual(after.data.guesses.r1.Ada, { s1: "Bea", s2: "Cal" });
    assert.equal(after.data.drafts.r1, undefined, "submitting clears that player's draft");
    // Bea's draft is still private and still not a submission.
    const bea = await post("state", { player: "Bea", token: BEA });
    assert.deepEqual(bea.data.drafts.r1.picks, { s2: "Cal" });
    assert.equal(bea.data.guesses.r1, undefined);
    assert.equal(bea.data.started.r1, 1);

    hooks = [];
    const again = await post("guess", {
      player: "Ada", token: ADA, roundId: "r1",
      picks: { s1: "Cal", s2: "Bea" }, notes: {}, draftClientAt: Date.now(),
    });
    assert.equal(again.status, 200);
    assert.equal(hooks.length, 1);
    assert.equal(hooks[0].body.firstSubmit, false);
    assert.equal(hooks[0].body.songsGuessed, 2);
    assert.equal(hooks[0].body.submittedCount, 1);

    // A draft stamped before the submission must not come back.
    const late = await post("draft", {
      player: "Ada", token: ADA, roundId: "r1",
      picks: { s1: "Bea" }, clientAt: submitted.data.at, notes: {},
    });
    assert.equal(late.data.ignored, true);
    assert.equal(late.data.reason, "submitted");
    const still = await post("state", { player: "Ada", token: ADA });
    assert.deepEqual(still.data.guesses.r1.Ada, { s1: "Cal", s2: "Bea" });
    assert.equal(still.data.drafts.r1, undefined);
  });

  test("over the name limit is rejected and not stored", async () => {
    const res = await post("draft", {
      player: "Bea", token: BEA, roundId: "r1",
      picks: { s1: "Ada", s2: "Ada" }, notes: {}, clientAt: Date.now(),
    });
    assert.equal(res.status, 400);
    assert.match(res.data.error, /Ada/);
    const bea = await post("state", { player: "Bea", token: BEA });
    assert.deepEqual(bea.data.drafts.r1.picks, { s2: "Cal" });
  });

  test("a closed or revealed round drops the draft and refuses another save", async () => {
    let res = await post("host/deadline", { code: HOST, roundId: "r1", closed: true });
    assert.equal(res.status, 200);
    assert.equal(res.data.round.guessingOpen, false);

    const bea = await post("state", { player: "Bea", token: BEA });
    assert.equal(bea.data.drafts.r1, undefined);
    assert.equal(store.keys().some(k => k.startsWith("drafts/r1/")), false);

    res = await post("draft", {
      player: "Bea", token: BEA, roundId: "r1",
      picks: { s3: "Ada" }, notes: {}, clientAt: Date.now(),
    });
    assert.equal(res.status, 409);
    res = await post("guess", {
      player: "Bea", token: BEA, roundId: "r1",
      picks: { s3: "Ada" }, notes: {},
    });
    assert.equal(res.status, 409);

    // Reopen, save a draft, then a passed deadline clears it.
    assert.equal((await post("host/deadline", { code: HOST, roundId: "r1", closed: false, guessDeadline: new Date(Date.now() + 86400000).toISOString() })).status, 200);
    assert.equal((await post("draft", {
      player: "Bea", token: BEA, roundId: "r1", picks: { s3: "Ada" }, notes: { s3: "note" }, clientAt: Date.now(),
    })).status, 200);
    assert.equal((await post("host/deadline", {
      code: HOST, roundId: "r1", guessDeadline: new Date(Date.now() - 60_000).toISOString(),
    })).status, 200);
    const afterDeadline = await post("state", { player: "Bea", token: BEA });
    assert.equal(afterDeadline.data.drafts.r1, undefined);
    assert.equal((await post("guess", {
      player: "Bea", token: BEA, roundId: "r1", picks: { s3: "Ada" }, notes: {},
    })).status, 409);

    // Reveal path also drops drafts. Use a fresh open round so Ada's submission stays scorable.
    const revealed = {
      ...round,
      id: "r2",
      status: "revealed",
      answers: { s1: "Ada", s2: "Bea", s3: "Cal" },
      guessDeadline: null,
      closedAt: null,
    };
    // Can't draft a round that is created already revealed: save it open, draft, then reveal.
    const open2 = { ...round, id: "r2", guessDeadline: null, closedAt: null };
    assert.equal((await post("host/round", { code: HOST, round: open2 })).status, 200);
    assert.equal((await post("draft", {
      player: "Bea", token: BEA, roundId: "r2", picks: { s1: "Cal" }, notes: {}, clientAt: Date.now(),
    })).status, 200);
    assert.equal((await post("host/round", { code: HOST, round: revealed })).status, 200);
    const afterReveal = await post("state", { player: "Bea", token: BEA });
    assert.equal(afterReveal.data.drafts.r2, undefined);
    assert.equal((await post("draft", {
      player: "Bea", token: BEA, roundId: "r2", picks: { s1: "Cal" }, notes: {}, clientAt: Date.now(),
    })).status, 409);

    // Ada's real submission on r1 is still there and was not turned into a draft.
    const ada = await post("state", { player: "Ada", token: ADA });
    assert.deepEqual(ada.data.guesses.r1.Ada, { s1: "Cal", s2: "Bea" });
  });

  test("deleting a round deletes its drafts", async () => {
    const open3 = { ...round, id: "r3", guessDeadline: null, closedAt: null };
    assert.equal((await post("host/round", { code: HOST, round: open3 })).status, 200);
    assert.equal((await post("draft", {
      player: "Ada", token: ADA, roundId: "r3", picks: { s1: "Bea" }, notes: {}, clientAt: Date.now(),
    })).status, 200);
    assert.equal((await post("host/delete", { code: HOST, id: "r3" })).status, 200);
    assert.equal(store.keys().some(k => k.startsWith("drafts/r3/") || k.startsWith("guesses/r3/") || k === "rounds/r3"), false);
  });
});
