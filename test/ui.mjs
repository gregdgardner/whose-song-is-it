// Drives the real page against the real API with an in-memory store:
// draft, reload, restore on a second device, submit, then a closed round.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import api, { __setStoreForTests } from "../netlify/functions/api.mjs";
import { memoryStore } from "./memory-store.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const store = memoryStore();
__setStoreForTests(() => store);

const webhooks = [];
const origFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  if (String(url).includes("example.test/hook")) {
    webhooks.push(JSON.parse(opts.body));
    return new Response("ok");
  }
  return origFetch(url, opts);
};
process.env.GUESS_WEBHOOK_URL = "https://example.test/hook";
process.env.GUESS_WEBHOOK_AUTH = "secret";

const HOST = "host-code";
const round = {
  id: "r1",
  title: "Friday songs",
  prompt: "Songs for the drive",
  players: ["Ada", "Bea", "Cal"],
  songs: [
    { id: "s1", title: "Song One", artist: "The A" },
    { id: "s2", title: "Song Two", artist: "The B" },
    { id: "s3", title: "Song Three", artist: "The C" },
  ],
  perPlayer: 0,
  status: "open",
  guessDeadline: null,
  closedAt: null,
};

function serve(port) {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname.startsWith("/api/")) {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = Buffer.concat(chunks);
        const request = new Request("http://127.0.0.1" + url.pathname, {
          method: req.method,
          headers: { "content-type": req.headers["content-type"] || "application/json" },
          body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
        });
        const response = await api(request, { site: { name: "test-league" } });
        const buf = Buffer.from(await response.arrayBuffer());
        const headers = {};
        response.headers.forEach((v, k) => { headers[k] = v; });
        res.writeHead(response.status, headers);
        res.end(buf);
        return;
      }
      const rel = decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname);
      const file = path.join(root, "public", path.normalize(rel));
      if (!file.startsWith(path.join(root, "public"))) { res.writeHead(403).end(); return; }
      const ext = path.extname(file);
      const types = { ".html": "text/html; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".webmanifest": "application/manifest+json" };
      res.writeHead(200, { "content-type": types[ext] || "application/octet-stream" });
      res.end(fs.readFileSync(file));
    } catch (e) {
      res.writeHead(500).end(String(e && e.stack || e));
    }
  }).listen(port);
}

async function post(base, pathName, body) {
  const res = await origFetch(base + "/api/" + pathName, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(pathName + " " + res.status + " " + (data.error || ""));
  return data;
}

async function signIn(page, name, pin) {
  await page.waitForSelector("#whoami");
  await page.evaluate(name => {
    const el = document.querySelector("#whoami");
    el.value = name;
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }, name);
  await page.waitForSelector("#pin");
  await page.locator("#pin").fill(pin);
  await page.locator("#pinform button.primary").click();
  await page.waitForFunction(() => !document.querySelector("#pinform"));
  await page.waitForSelector('select[data-song="s1"]:not([disabled])');
}

async function choose(page, song, name) {
  await page.waitForSelector(`select[data-song="${song}"]:not([disabled])`);
  await page.evaluate(({ song, name }) => {
    const el = document.querySelector(`select[data-song="${song}"]`);
    el.value = name;
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }, { song, name });
}

async function flagText(page) {
  return page.locator("#saveflag").textContent().catch(() => "");
}

const errors = [];
let browser, server;
try {
  const pw = process.env.PLAYWRIGHT_PATH || "playwright";
  const mod = await import(pw);
  const chromium = mod.chromium || mod.default?.chromium;
  if (!chromium) throw new Error("Playwright did not load. Install it and set PLAYWRIGHT_PATH if it is not in node_modules.");
  server = serve(0);
  await new Promise(r => server.once("listening", r));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  await post(base, "host/login", { code: HOST });
  await post(base, "host/round", { code: HOST, round });

  browser = await chromium.launch({
    channel: "chrome",
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  const desktop = { width: 1100, height: 800 };
  const page = await browser.newPage({ viewport: desktop });
  page.on("pageerror", err => errors.push(String(err)));
  await page.goto(base + "/", { waitUntil: "domcontentloaded" });
  await signIn(page, "Ada", "1234");

  await choose(page, "s1", "Bea");
  await page.locator('input[data-note="s1"]').fill("sounds like Bea");
  await page.waitForFunction(() => document.querySelector("#saveflag")?.dataset.save === "saved");
  assert.match(await flagText(page), /Saved, not submitted/);
  assert.match(await page.locator("#view-play").innerText(), /0 players have submitted/);
  assert.equal(webhooks.length, 0);

  let state = await post(base, "state", { player: "Ada", token: await page.evaluate(() => localStorage.getItem("wsii.token")) });
  assert.deepEqual(state.drafts.r1.picks, { s1: "Bea" });
  assert.equal(state.drafts.r1.notes.s1, "sounds like Bea");
  assert.equal(state.started.r1, undefined);

  // The site can't be reached: the pick stays in this browser and is labeled that way.
  await page.route("**/api/draft", route => route.abort());
  await choose(page, "s2", "Cal");
  await page.waitForFunction(() => document.querySelector("#saveflag")?.dataset.save === "local");
  assert.match(await flagText(page), /Saved on this device only/);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector('select[data-song="s2"]');
  assert.equal(await page.locator('select[data-song="s1"]').inputValue(), "Bea");
  assert.equal(await page.locator('select[data-song="s2"]').inputValue(), "Cal");
  assert.equal(await page.locator('input[data-note="s1"]').inputValue(), "sounds like Bea");
  assert.equal(await page.locator("#saveflag").getAttribute("data-save"), "local");

  await page.unroute("**/api/draft");
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => document.querySelector("#saveflag")?.dataset.save === "saved");
  state = await post(base, "state", { player: "Ada", token: await page.evaluate(() => localStorage.getItem("wsii.token")) });
  assert.deepEqual(state.drafts.r1.picks, { s1: "Bea", s2: "Cal" });
  assert.equal(webhooks.length, 0);

  // Same name and PIN on a second device picks up the draft.
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 } });
  phone.on("pageerror", err => errors.push("phone: " + err));
  await phone.goto(base + "/", { waitUntil: "domcontentloaded" });
  await signIn(phone, "Ada", "1234");
  await phone.waitForFunction(() => document.querySelector('select[data-song="s1"]')?.value === "Bea");
  assert.equal(await phone.locator('select[data-song="s2"]').inputValue(), "Cal");
  assert.equal(await phone.locator('input[data-note="s1"]').inputValue(), "sounds like Bea");
  assert.match(await flagText(phone), /Saved, not submitted/);
  assert.ok(await phone.locator("#submit-picks").boundingBox());
  assert.ok(await phone.locator("#saveflag").boundingBox());

  // Back on the first device: submit is the only thing that counts.
  await page.bringToFront();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.locator("#submit-picks").boundingBox());
  await page.setViewportSize(desktop);
  await page.locator("#submit-picks").click();
  await page.waitForFunction(() => /Submitted/.test(document.querySelector("#submit-picks")?.textContent || ""));
  assert.equal(await page.locator("#saveflag").count(), 0);
  assert.match(await page.locator("#view-play").innerText(), /1 player has submitted/);
  assert.equal(webhooks.length, 1);
  assert.equal(webhooks[0].event, "guess_submitted");
  assert.equal(webhooks[0].player, "Ada");
  assert.equal(webhooks[0].songsGuessed, 2);
  assert.equal(webhooks[0].picks, undefined);

  state = await post(base, "state", { player: "Ada", token: await page.evaluate(() => localStorage.getItem("wsii.token")) });
  assert.deepEqual(state.guesses.r1.Ada, { s1: "Bea", s2: "Cal" });
  assert.equal(state.drafts.r1, undefined);
  assert.equal(state.started.r1, 1);

  // An edit after submit is a draft again, not a new notification.
  await choose(page, "s1", "Cal");
  await page.waitForFunction(() => document.querySelector("#saveflag")?.dataset.save === "saved");
  assert.match(await page.locator("#submit-picks").innerText(), /Submit changes/);
  assert.equal(webhooks.length, 1);
  state = await post(base, "state", { player: "Ada", token: await page.evaluate(() => localStorage.getItem("wsii.token")) });
  assert.deepEqual(state.drafts.r1.picks, { s1: "Cal", s2: "Cal" });
  assert.deepEqual(state.guesses.r1.Ada, { s1: "Bea", s2: "Cal" });
  assert.equal(state.started.r1, 1);

  // Someone who only has a draft is not counted as submitted.
  const bea = await browser.newPage({ viewport: desktop });
  bea.on("pageerror", err => errors.push("bea: " + err));
  await bea.goto(base + "/", { waitUntil: "domcontentloaded" });
  await signIn(bea, "Bea", "5678");
  await choose(bea, "s3", "Ada");
  await bea.waitForFunction(() => document.querySelector("#saveflag")?.dataset.save === "saved");
  assert.match(await bea.locator("#view-play").innerText(), /1 player has submitted/);
  assert.equal(webhooks.length, 1);

  // Picks already on this browser from before drafts existed get saved to the site too.
  const cal = await browser.newPage({ viewport: desktop });
  await cal.addInitScript(() => {
    localStorage.setItem("wsii.player", "Cal");
    localStorage.setItem("wsii.pin", "9999");
    localStorage.setItem("wsii.token", "d".repeat(32));
    localStorage.setItem("wsii.picks", JSON.stringify({ r1: { s1: "Ada" } }));
  });
  cal.on("pageerror", err => errors.push("cal: " + err));
  await cal.goto(base + "/", { waitUntil: "domcontentloaded" });
  await cal.waitForFunction(() => document.querySelector('select[data-song="s1"]')?.value === "Ada");
  await cal.waitForFunction(() => document.querySelector("#saveflag")?.dataset.save === "saved");
  const calState = await post(base, "state", { player: "Cal", token: "d".repeat(32) });
  assert.deepEqual(calState.drafts.r1.picks, { s1: "Ada" });
  assert.equal(calState.started.r1, 1);
  assert.equal(webhooks.length, 1);

  // Host closes guessing. The unsent draft goes away; the real submission stays.
  await page.bringToFront();
  await page.locator("#tab-host").click();
  await page.locator("#h-code").fill(HOST);
  await page.locator("#hostlogin button").click();
  await page.waitForSelector("#hostpick");
  await page.evaluate(() => {
    const el = document.querySelector("#hostpick");
    el.value = "r1";
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await page.waitForSelector("#h-close");
  await page.locator("#h-close").click();
  await page.waitForSelector("#h-unclose");

  await page.locator("#tab-play").click();
  await page.waitForFunction(() => /Guessing closed/.test(document.querySelector("#submit-picks")?.textContent || ""));
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector('select[data-song="s1"]');
  assert.equal(await page.locator('select[data-song="s1"]').inputValue(), "Bea");
  assert.equal(await page.locator('select[data-song="s2"]').inputValue(), "Cal");
  assert.equal(await page.locator('select[data-song="s1"]').isDisabled(), true);
  assert.match(await page.locator("#view-play").innerText(), /locked in/);
  assert.equal(await page.locator("#submit-picks").isDisabled(), true);

  await bea.reload({ waitUntil: "domcontentloaded" });
  await bea.waitForSelector('select[data-song="s3"]');
  assert.equal(await bea.locator('select[data-song="s3"]').inputValue(), "");
  assert.equal(await bea.locator('select[data-song="s3"]').isDisabled(), true);
  assert.match(await bea.locator("#view-play").innerText(), /didn't submit/);
  assert.equal(await bea.locator("#submit-picks").isDisabled(), true);

  state = await post(base, "state", { player: "Ada", token: await page.evaluate(() => localStorage.getItem("wsii.token")) });
  assert.deepEqual(state.guesses.r1.Ada, { s1: "Bea", s2: "Cal" });
  assert.deepEqual(state.notes.r1.Ada, { s1: "sounds like Bea" });
  assert.equal(state.drafts.r1, undefined);
  const beaState = await post(base, "state", { player: "Bea", token: await bea.evaluate(() => localStorage.getItem("wsii.token")) });
  assert.equal(beaState.drafts.r1, undefined);
  assert.equal(beaState.guesses.r1, undefined);
  assert.equal(webhooks.length, 1);
  assert.deepEqual(errors, []);
  console.log("ui flow ok");
} finally {
  if (browser) await browser.close();
  if (server) await new Promise(r => server.close(r));
  globalThis.fetch = origFetch;
}
