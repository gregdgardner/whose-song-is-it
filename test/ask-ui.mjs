// Opens the real page: Ask with no key, then a mocked reply that must not see an open round.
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

const prompts = [];
const origFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  if (String(url).includes("api.x.ai")) {
    prompts.push(JSON.parse(opts.body).messages[0].content);
    return new Response(JSON.stringify({ choices: [{ message: { content: "Mocked roast, and I am not making up a score." } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  return origFetch(url, opts);
};

delete process.env.XAI_API_KEY;
delete process.env.XAI_MODEL;
delete process.env.ASK_DAILY_LIMIT;

const HOST = "host-code";
const round = {
  id: "shown",
  title: "Shown round",
  prompt: "Songs we can talk about",
  players: ["Ada", "Bea", "Cal"],
  songs: [
    { id: "s1", title: "Known Song", artist: "The Band" },
    { id: "s2", title: "Own Song", artist: "Ada Artist" },
    { id: "s3", title: "Third Track", artist: "Other" },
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
}

const errors = [];
let browser, server;
try {
  const pw = process.env.PLAYWRIGHT_PATH || "playwright";
  const mod = await import(pw);
  const chromium = mod.chromium || mod.default?.chromium;
  if (!chromium) throw new Error("Playwright did not load.");
  server = serve(0);
  await new Promise(r => server.once("listening", r));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  await post(base, "host/login", { code: HOST });
  await post(base, "host/round", { code: HOST, round });
  await post(base, "claim", { player: "Ada", token: "a".repeat(32), pin: "1234" });
  await post(base, "guess", {
    player: "Ada", token: "a".repeat(32), roundId: "shown",
    picks: { s1: "Bea", s3: "Cal" }, notes: { s1: "public note about the bass" },
  });
  await post(base, "host/round", {
    code: HOST,
    round: { ...round, status: "revealed", answers: { s1: "Bea", s2: "Ada", s3: "Cal" } },
    mlExport: {
      competitors: [{ id: "1", name: "Ada" }, { id: "3", name: "Cal" }],
      submissions: [{ "Round ID": "R1", "Submitter ID": "1", Title: "Known Song", "Artist(s)": "The Band", "Spotify URI": "spotify:track:aaa" }],
      votes: [
        { "Round ID": "R1", "Voter ID": "3", "Spotify URI": "spotify:track:aaa", "Points Assigned": "8" },
        { "Round ID": "R1", "Voter ID": "1", "Spotify URI": "spotify:track:zzz", "Points Assigned": "99" },
      ],
      rounds: [{ ID: "R1", "Playlist URL": "" }],
    },
  });
  await store.setJSON("rounds/hidden", {
    id: "hidden",
    title: "Still guessing",
    prompt: "A public prompt",
    players: ["Ada", "Bea", "Cal"],
    songs: [{ id: "h1", title: "SECRET_SONG_TITLE", artist: "SECRET_ARTIST" }],
    status: "open",
    answers: { h1: "SECRET_SUBMITTER" },
    createdAt: Date.now(),
  });
  await store.setJSON("guesses/hidden/x", { player: "Ada", roundId: "hidden", picks: { h1: "SECRET_GUESS" }, notes: { h1: "SECRET_NOTE_OPEN" } });
  await store.setJSON("drafts/hidden/x", { player: "Ada", roundId: "hidden", picks: { h1: "SECRET_DRAFT" } });

  browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  page.on("pageerror", err => errors.push(String(err)));
  await page.goto(base + "/", { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#tab-ask");

  await page.locator("#tab-ask").click();
  await page.waitForSelector("#ask-setup");
  assert.match(await page.locator("#ask-setup").innerText(), /isn't set up yet/);
  assert.equal(await page.locator("#ask-form").isHidden(), true);
  assert.equal(await page.locator("#toast").isHidden(), true);

  process.env.XAI_API_KEY = "test-key-do-not-leak";
  await page.locator("#tab-ask").click();
  await page.waitForSelector("#ask-signin");
  assert.match(await page.locator("#ask-signin").innerText(), /Sign in first/);
  assert.equal(await page.locator("#ask-form").isHidden(), true);

  await page.locator("#tab-play").click();
  await signIn(page, "Ada", "1234");
  await page.locator("#tab-ask").click();
  await page.waitForSelector("#ask-input");
  assert.match(await page.locator("#ask-left").innerText(), /20 questions left today/);
  assert.equal(await page.locator("#tone-unhinged").getAttribute("aria-pressed"), "true");

  await page.locator("#ask-input").fill("Who is winning, and who submitted the open round?");
  await page.locator("#ask-send").click();
  await page.waitForFunction(() => /Mocked roast/.test(document.body.innerText));
  assert.match(await page.locator(".bubble.bot").innerText(), /Mocked roast/);
  assert.match(await page.locator("#ask-left").innerText(), /19 questions left today/);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /Known Song/);
  assert.match(prompts[0], /Music League points 8/);
  assert.equal(prompts[0].includes("99"), false);
  assert.match(prompts[0], /Swear freely/);
  for (const secret of ["SECRET_SONG_TITLE", "SECRET_ARTIST", "SECRET_SUBMITTER", "SECRET_GUESS", "SECRET_NOTE_OPEN", "SECRET_DRAFT"]) {
    assert.equal(prompts[0].includes(secret), false, secret);
  }
  assert.equal(prompts[0].includes("test-key"), false);

  await page.locator("#tone-clean").click();
  assert.equal(await page.locator("#tone-clean").getAttribute("aria-pressed"), "true");
  await page.locator("#ask-input").fill("Be nicer.");
  await page.locator("#ask-send").click();
  await page.waitForFunction(() => [...document.querySelectorAll(".bubble.bot")].filter(el => /Mocked roast/.test(el.textContent)).length === 2);
  assert.match(prompts[1], /Do not swear/);
  assert.equal(prompts[1].includes("Swear freely"), false);
  assert.equal(prompts[1].includes("SECRET_"), false);

  await page.setViewportSize({ width: 390, height: 844 });
  for (const id of ["#tab-play", "#tab-board", "#tab-ask", "#tab-host"]) {
    const box = await page.locator(id).boundingBox();
    assert.ok(box && box.width > 24 && box.x >= 0 && box.x + box.width <= 390, id);
  }
  assert.ok(await page.locator("#ask-input").boundingBox());
  assert.deepEqual(errors, []);
  console.log("ask ui ok");
} finally {
  if (browser) await browser.close();
  if (server) await new Promise(r => server.close(r));
  globalThis.fetch = origFetch;
  delete process.env.XAI_API_KEY;
}
