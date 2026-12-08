// Builds the only season text the Ask bot is allowed to see.
// Unrevealed rounds contribute a stub: title and status, nothing that names a submitter,
// a voter, a guess, a note, or a song. Drafts are never passed in and never read here.

export const PERFECT_BONUS = 3;

// Same rules as scoreFor in public/index.html. A player's own song never counts.
export function scoreFor(round, picks, player) {
  if (round.status !== "revealed" || !round.answers) return null;
  let correct = 0, possible = 0;
  for (const song of round.songs || []) {
    const ans = round.answers[song.id];
    if (!ans || ans === player) continue;
    possible++;
    if (picks && picks[song.id] === ans) correct++;
  }
  const perfect = possible > 0 && correct === possible;
  return { correct, possible, perfect, points: correct + (perfect ? PERFECT_BONUS : 0) };
}

const oneLine = (s, max = 240) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, max);

function hiddenLabel(round, now) {
  if (round.closedAt) return "guessing is closed, and the round is not revealed";
  if (round.guessDeadline && now >= Date.parse(round.guessDeadline)) return "guessing is closed, and the round is not revealed";
  if (round.status === "open") return "guessing is still open";
  return "the round is not revealed";
}

function songIndex(round) {
  const map = new Map();
  (round.songs || []).forEach((song, i) => map.set(song.id, i + 1));
  return map;
}

function mlText(entry) {
  if (!entry || !Number.isFinite(Number(entry.points))) return "Music League points not saved";
  const ballots = (entry.votes || [])
    .filter(v => v && v.player && Number.isFinite(Number(v.points)))
    .map(v => `${oneLine(v.player, 80)} ${Number(v.points)}`)
    .join(", ");
  return `Music League points ${Number(entry.points)}${ballots ? ` (${ballots})` : ""}`;
}

function guessLine(round, player, picks, noteMap) {
  const sc = scoreFor(round, picks, player);
  const idx = songIndex(round);
  const bits = [];
  for (const song of round.songs || []) {
    const n = idx.get(song.id);
    const ans = round.answers?.[song.id];
    if (ans && ans === player) { bits.push(`${n} own song, not scored`); continue; }
    const guess = picks?.[song.id];
    if (!guess) { bits.push(`${n} no guess`); continue; }
    bits.push(`${n} guessed ${oneLine(guess, 80)}, ${guess === ans ? "right" : "wrong"}`);
  }
  const notes = [];
  for (const [songId, text] of Object.entries(noteMap || {})) {
    const n = idx.get(songId);
    const clean = oneLine(text, 200);
    if (n && clean) notes.push(`note on ${n}: ${clean}`);
  }
  const bonus = sc.perfect ? `perfect bonus +${PERFECT_BONUS}` : "no perfect bonus";
  return `${oneLine(player, 80)}: ${sc.points} Whose Song Is It pts (${sc.correct}/${sc.possible} correct, ${bonus}). ${bits.join("; ")}${notes.length ? ". " + notes.join("; ") : ""}`;
}

// rounds, guesses, notes, and ml are the raw stored records. This function decides what is visible.
export function seasonForAsk({ rounds, guesses, notes, ml, asker, now = Date.now() }) {
  const sorted = [...(rounds || [])].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  const lines = [];
  const totals = new Map();
  lines.push(`The player asking is ${oneLine(asker, 80) || "unknown"}.`);
  lines.push("Only REVEALED rounds include songs, submitters, Music League votes, guesses, notes, and scores.");

  const done = sorted.filter(r => r && r.status === "revealed" && r.answers && typeof r.answers === "object");
  if (done.length) {
    lines.push(`SEASON: ${done.length} revealed round${done.length === 1 ? "" : "s"}, in order: ${done.map((r, i) => `${i + 1}. ${oneLine(r.title, 80)} (${(r.songs || []).length} songs)`).join("; ")}.`);
  }

  for (const round of sorted) {
    const revealed = round && round.status === "revealed" && round.answers && typeof round.answers === "object";
    if (!revealed) {
      const songs = (round?.songs || []).length;
      const players = (round?.players || []).length;
      const count = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
      lines.push("");
      lines.push(`ROUND "${oneLine(round?.title, 120) || "Untitled"}" — NOT REVEALED (${hiddenLabel(round || {}, now)}). ${count(songs, "song")}, ${count(players, "player")}. Prompt: ${oneLine(round?.prompt, 300) || "(none)"}. Submitters, song titles, votes, guesses, notes, and scores are hidden. Do not guess them.`);
      continue;
    }
    const roundGuesses = guesses?.[round.id] || {};
    const roundNotes = notes?.[round.id] || {};
    const roundMl = ml?.[round.id] || null;
    const hasMl = !!(roundMl && Object.keys(roundMl).length);
    lines.push("");
    lines.push(`ROUND "${oneLine(round.title, 120)}" — REVEALED`);
    if (round.prompt && round.prompt !== round.title) lines.push(`Prompt: ${oneLine(round.prompt, 300)}`);
    lines.push(hasMl ? "Songs:" : "Songs (Music League vote points were not saved for this round; do not invent them):");
    (round.songs || []).forEach((song, i) => {
      const submitter = oneLine(round.answers[song.id], 80) || "unknown";
      const votes = hasMl ? ` — ${mlText(roundMl[song.id])}` : "";
      lines.push(`${i + 1}. ${oneLine(song.title, 160)} — ${oneLine(song.artist, 160) || "unknown artist"} — submitted by ${submitter}${votes}`);
    });
    const guessers = Object.entries(roundGuesses).filter(([, picks]) => picks && Object.keys(picks).length);
    if (!guessers.length) {
      lines.push("Submitted guesses: none.");
    } else {
      lines.push("Submitted guesses:");
      for (const [player, picks] of guessers.sort((a, b) => a[0].localeCompare(b[0]))) {
        const sc = scoreFor(round, picks, player);
        const row = totals.get(player) || { player, points: 0, correct: 0, possible: 0 };
        row.points += sc.points;
        row.correct += sc.correct;
        row.possible += sc.possible;
        totals.set(player, row);
        lines.push(guessLine(round, player, picks, roundNotes[player]));
      }
    }
  }

  // Precomputed Music League rollups (revealed rounds only) so the model never has to add up the season itself.
  const mlTotals = new Map(), tops = [];
  for (const round of done) {
    const roundMl = ml?.[round.id];
    if (!roundMl) continue;
    const rows = [];
    for (const song of round.songs || []) {
      const e = roundMl[song.id], who = round.answers[song.id];
      if (!e || !Number.isFinite(Number(e.points)) || !who) continue;
      rows.push({ song, who, points: Number(e.points) });
      const t = mlTotals.get(who) || { points: 0, songs: 0 }; t.points += Number(e.points); t.songs++; mlTotals.set(who, t);
    }
    rows.sort((a, b) => b.points - a.points);
    if (rows.length) tops.push(`${oneLine(round.title, 80)}: ` + rows.slice(0, 3).map(r => `${oneLine(r.song.title, 80)} (${oneLine(r.who, 60)}, ${r.points})`).join("; ") + ` | lowest: ${oneLine(rows.at(-1).song.title, 80)} (${oneLine(rows.at(-1).who, 60)}, ${rows.at(-1).points})`);
  }
  if (tops.length) {
    lines.push("", "MUSIC LEAGUE TOP 3 SONGS PER ROUND (already computed, all revealed rounds):", ...tops);
    lines.push("", "MUSIC LEAGUE POINTS RECEIVED BY SUBMITTER, WHOLE SEASON (already computed):");
    [...mlTotals].sort((a, b) => b[1].points - a[1].points).forEach(([p, v], i) => lines.push(`${i + 1}. ${oneLine(p, 80)} — ${v.points} pts over ${v.songs} songs`));
  }

  const board = [...totals.values()].sort((a, b) => b.points - a.points || b.correct - a.correct || a.player.localeCompare(b.player));
  lines.push("");
  if (!board.length) {
    lines.push("WHOSE SONG IS IT STANDINGS: no scored guesses in revealed rounds yet.");
  } else {
    lines.push("WHOSE SONG IS IT STANDINGS (revealed rounds only, already scored):");
    board.forEach((row, i) => {
      lines.push(`${i + 1}. ${oneLine(row.player, 80)} — ${row.points} pts, ${row.correct}/${row.possible} correct`);
    });
  }
  return lines.join("\n");
}
