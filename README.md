# Whose Song Is It?

A side game for Music League: players guess who submitted each song in a round, and score points once the host reveals the real submitters.

## How it runs

- `public/index.html` is the whole page.
- `netlify/functions/api.mjs` is a small Netlify Function that saves rounds and guesses in Netlify Blobs (no database to set up).
- Other players' guesses stay on the server until a round is revealed.
- The first host code entered on the Host tab becomes the host code.

## Deploying on Netlify

1. In Netlify, choose **Add new site → Import an existing project → GitHub**, and pick this repository.
2. Leave the build settings as they are (`netlify.toml` sets them) and click **Deploy**.
3. Open the site, go to the **Host** tab, and set your host code right away.

## Scoring

1 point per song matched to the right person, plus 3 for a perfect round. A player's own song never counts.

## Ask tab

The Ask tab is a sarcastic chatbot about this site's revealed rounds: who submitted each song, the Music League points those songs got, and how everyone guessed. It does not know anything about a round that hasn't been revealed.

It stays off until the site has an xAI API key. In Netlify, for each league site, set:

- `XAI_API_KEY` — the key from xAI. This is what turns Ask on. The page never sees it.
- `XAI_MODEL` — optional. Defaults to `grok-4.20-0309-non-reasoning`.
- `ASK_DAILY_LIMIT` — optional. How many questions one player can ask per day. Defaults to 20.

When the host reveals a round, also choose `votes.csv` from the Music League export so Ask can talk about the points each song got. For a round that was already revealed, upload `submissions.csv`, `competitors.csv`, and `votes.csv` again and press Update answers.
