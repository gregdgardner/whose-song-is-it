// Turns a Music League export (the same submissions.csv, votes.csv, competitors.csv,
// and optional rounds.csv the Host tab already uses) into per-song point totals
// for one revealed round. votes.csv columns this understands: Round ID, Voter ID,
// Spotify URI, Points Assigned. Title matching matches the Host tab.

const normTitle = t => String(t || "").toLowerCase().replace(/\s+-\s+.*$/, "").replace(/\s*[([].*?[)\]]/g, "").replace(/&/g, "and").replace(/[^a-z0-9]+/g, "");
const normFull = t => String(t || "").toLowerCase().replace(/\s+-\s+.*$/, "").replace(/&/g, "and").replace(/[^a-z0-9]+/g, "");
const normArtistWords = a => String(a || "").toLowerCase().replace(/&/g, " and ").split(/[^a-z0-9]+/).filter(w => w.length > 2 && !["the", "and", "feat"].includes(w));
const normURL = u => String(u || "").split("?")[0].replace(/\/+$/, "").toLowerCase();
const trackId = u => String(u || "").trim().toLowerCase().split(/[:/]/).filter(Boolean).pop() || "";

function field(row, names) {
  if (!row || typeof row !== "object") return "";
  const keys = Object.keys(row);
  for (const name of names) {
    const hit = keys.find(k => k.toLowerCase() === name);
    if (hit != null && String(row[hit]).trim()) return String(row[hit]).trim();
  }
  return "";
}

function competitorMap(list) {
  const map = {};
  for (const c of list || []) {
    const id = String(c.id ?? c.ID ?? field(c, ["id"]) ?? "").trim();
    const name = String(c.name ?? c.Name ?? field(c, ["name"]) ?? "").trim();
    if (id && name) map[id] = name;
  }
  return map;
}

function toPlayer(idOrName, nameById, lower) {
  const named = nameById[idOrName] || idOrName;
  if (!named) return null;
  const raw = String(named).trim();
  return lower[raw.toLowerCase()] || lower[raw.replace(/\s\(\d+\)$/, "").toLowerCase()] || null;
}

function matchRoundId(round, submissions, mlRounds) {
  if (mlRounds.length && round.playlist) {
    const hit = mlRounds.find(row => normURL(field(row, ["playlist url"])) === normURL(round.playlist));
    const id = hit && field(hit, ["id"]);
    if (id) return id;
  }
  const want = new Set((round.songs || []).map(song => normTitle(song.title)));
  const score = {};
  for (const row of submissions) {
    const title = normTitle(field(row, ["title", "song", "song title"]));
    if (!want.has(title)) continue;
    const id = field(row, ["round id", "round"]);
    if (id) score[id] = (score[id] || 0) + 1;
  }
  return Object.entries(score).sort((a, b) => b[1] - a[1])[0]?.[0] || "";
}

function matchSubmission(song, pool) {
  const titleOf = row => field(row, ["title", "song", "song title"]);
  const artistOf = row => field(row, ["artist(s)", "artist", "artists"]);
  let found = pool.filter(row => normFull(titleOf(row)) === normFull(song.title));
  if (!found.length) found = pool.filter(row => normTitle(titleOf(row)) === normTitle(song.title));
  if (found.length > 1) {
    const words = normArtistWords(song.artist);
    const byArtist = found.filter(row => normArtistWords(artistOf(row)).some(word => words.includes(word)));
    if (byArtist.length) found = byArtist;
  }
  return found.length === 1 ? found[0] : null;
}

// Returns { ml: { songId: { points, votes: [{player, points}] } }, matched }.
// matched is how many of this round's songs the export could be tied to.
// An empty result means "don't replace votes already saved."
export function mlFromExport(round, exp) {
  const submissions = Array.isArray(exp?.submissions) ? exp.submissions : [];
  const voteRows = Array.isArray(exp?.votes) ? exp.votes : [];
  const mlRounds = Array.isArray(exp?.rounds) ? exp.rounds : [];
  if (!round || !submissions.length || !voteRows.length) return { ml: {}, matched: 0 };

  const nameById = competitorMap(exp?.competitors);
  const lower = Object.fromEntries((round.players || []).map(name => [String(name).toLowerCase(), name]));
  const roundId = matchRoundId(round, submissions, mlRounds);
  const pool = submissions.filter(row => !roundId || field(row, ["round id", "round"]) === roundId);
  const voteRoundIds = new Set(voteRows.map(row => field(row, ["round id", "round"])).filter(Boolean));
  const covers = !voteRoundIds.size || !!(roundId && voteRoundIds.has(roundId));
  if (!covers) return { ml: {}, matched: 0 };

  const votesForRound = voteRows.filter(row => {
    const id = field(row, ["round id", "round"]);
    return !roundId || !id || id === roundId;
  });

  const ml = {};
  let matched = 0;
  for (const song of round.songs || []) {
    const sub = matchSubmission(song, pool);
    if (!sub) continue;
    const uri = trackId(field(sub, ["spotify uri", "spotify track id", "track id", "uri"]));
    const title = normTitle(field(sub, ["title", "song", "song title"]));
    const rows = votesForRound.filter(row => {
      const voteUri = trackId(field(row, ["spotify uri", "spotify track id", "track id", "uri"]));
      if (uri && voteUri) return voteUri === uri;
      const voteTitle = normTitle(field(row, ["title", "song", "song title"]));
      return !!voteTitle && voteTitle === title;
    });
    let points = 0;
    const byVoter = new Map();
    for (const row of rows) {
      const raw = field(row, ["points assigned", "points", "vote"]);
      if (raw === "") continue;
      const n = Number(raw);
      if (!Number.isFinite(n)) continue;
      points += n;
      const voter = toPlayer(field(row, ["voter id", "voter", "voter name"]), nameById, lower);
      if (voter) byVoter.set(voter, (byVoter.get(voter) || 0) + n);
    }
    ml[song.id] = {
      points,
      votes: [...byVoter.entries()]
        .map(([player, n]) => ({ player, points: n }))
        .sort((a, b) => b.points - a.points || a.player.localeCompare(b.player)),
    };
    matched++;
  }
  return { ml, matched };
}
