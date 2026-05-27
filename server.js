const express = require('express');
const path = require('path');
const Anthropic = require('@anthropic-ai/sdk');
const db = require('./db');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

function buildPrompt(lovedAlbums, passedAlbums, allRecommended, note) {
  const lovedSection = lovedAlbums.length > 0
    ? lovedAlbums.map(a => `- ${a.artist} — ${a.album_name} [${a.genre}]`).join('\n')
    : 'None yet — use the base taste profile only.';

  const passedSection = passedAlbums.length > 0
    ? passedAlbums.map(a => `- ${a.artist} — ${a.album_name}`).join('\n')
    : 'None.';

  const previousSection = allRecommended.length > 0
    ? allRecommended.map(a => `- ${a.artist} — ${a.album_name}`).join('\n')
    : 'None.';

  const noteSection = note && note.trim()
    ? `\nUSER DIRECTION FOR THIS BATCH:\n${note.trim()}\n`
    : '';

  return `You are an expert music curator. Recommend exactly 5 albums for a listener with this taste profile.

CORE TASTE PROFILE:
- Americana / Alt-Country: Jason Isbell, Drive-By Truckers, James McMurtry, John Prine, Wilco, Tyler Childers, Bob Dylan, Guy Clark, Sturgill Simpson
- Punk: Propagandhi, Against Me!, Bad Religion
- Indie Folk / Indie Rock: Phoebe Bridgers, Waxahatchee, Gillian Welch, Lucinda Williams, Bon Iver, The National, Radiohead

ABSOLUTE RULES:
1. NEVER recommend any album by the artists listed in the taste profile above.
2. NEVER recommend any album in the "Previously Recommended" list.
3. Each of the 5 albums must be by a different artist.
4. Recommend real, released albums with accurate metadata.

PREVIOUSLY LOVED (lean toward similar):
${lovedSection}

PREVIOUSLY PASSED (avoid similar):
${passedSection}

PREVIOUSLY RECOMMENDED (do not repeat):
${previousSection}
${noteSection}
Respond with ONLY a valid JSON array — no markdown, no explanation, no wrapper object. Exactly this structure:
[
  {
    "artist": "Artist Name",
    "album_name": "Album Title",
    "year": 2015,
    "genre": "Specific Genre",
    "reason": "2–3 sentence explanation connecting this album to the listener's specific taste — name the actual artists or qualities it echoes."
  }
]`;
}

function parseAlbums(text) {
  const match = text.match(/\[[\s\S]*\]/);
  if (!match) throw new Error('No JSON array found in response');
  const albums = JSON.parse(match[0]);
  if (!Array.isArray(albums) || albums.length === 0) throw new Error('Empty or invalid album array');
  return albums;
}

// GET /api/recommendations — current batch with ratings
app.get('/api/recommendations', (req, res) => {
  const batch = db.prepare(`
    SELECT r.*, ra.rating
    FROM recommendations r
    LEFT JOIN ratings ra ON r.id = ra.recommendation_id
    WHERE r.batch_id = (SELECT MAX(batch_id) FROM recommendations)
    ORDER BY r.id
  `).all();
  res.json(batch);
});

// POST /api/recommendations/generate — create a new batch
app.post('/api/recommendations/generate', async (req, res) => {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: 'ANTHROPIC_API_KEY environment variable is not set.' });
  }

  const { note } = req.body;

  const lovedAlbums = db.prepare(`
    SELECT r.artist, r.album_name, r.genre
    FROM recommendations r
    JOIN ratings ra ON r.id = ra.recommendation_id
    WHERE ra.rating = 'loved'
    ORDER BY ra.created_at DESC
    LIMIT 30
  `).all();

  const passedAlbums = db.prepare(`
    SELECT r.artist, r.album_name
    FROM recommendations r
    JOIN ratings ra ON r.id = ra.recommendation_id
    WHERE ra.rating = 'pass'
    ORDER BY ra.created_at DESC
    LIMIT 30
  `).all();

  const allRecommended = db.prepare(`SELECT artist, album_name FROM recommendations`).all();

  const prompt = buildPrompt(lovedAlbums, passedAlbums, allRecommended, note);

  try {
    const client = new Anthropic({ apiKey });
    const message = await client.messages.create({
      model: 'claude-sonnet-4-20250514',
      max_tokens: 2048,
      messages: [{ role: 'user', content: prompt }],
    });

    const albums = parseAlbums(message.content[0].text);

    const maxBatch = db.prepare('SELECT MAX(batch_id) as max FROM recommendations').get();
    const batchId = (maxBatch.max || 0) + 1;

    const insert = db.prepare(`
      INSERT INTO recommendations (batch_id, artist, album_name, year, genre, reason)
      VALUES (?, ?, ?, ?, ?, ?)
    `);

    db.exec('BEGIN');
    try {
      for (const a of albums) {
        insert.run(batchId, a.artist, a.album_name, a.year, a.genre, a.reason);
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }

    const newBatch = db.prepare(`
      SELECT r.*, ra.rating
      FROM recommendations r
      LEFT JOIN ratings ra ON r.id = ra.recommendation_id
      WHERE r.batch_id = ?
      ORDER BY r.id
    `).all(batchId);

    res.json(newBatch);
  } catch (err) {
    console.error('Generation error:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/ratings — save or update a rating
app.post('/api/ratings', (req, res) => {
  const { recommendation_id, rating } = req.body;
  if (!recommendation_id || !['loved', 'interested', 'pass'].includes(rating)) {
    return res.status(400).json({ error: 'Invalid payload' });
  }

  db.prepare(`
    INSERT INTO ratings (recommendation_id, rating, created_at)
    VALUES (?, ?, datetime('now'))
    ON CONFLICT(recommendation_id) DO UPDATE SET rating = excluded.rating, created_at = excluded.created_at
  `).run(recommendation_id, rating);

  res.json({ success: true });
});

// GET /api/loved — all loved albums, newest first
app.get('/api/loved', (req, res) => {
  const loved = db.prepare(`
    SELECT r.id, r.artist, r.album_name, r.year, r.genre, r.reason, ra.created_at as rated_at
    FROM recommendations r
    JOIN ratings ra ON r.id = ra.recommendation_id
    WHERE ra.rating = 'loved'
    ORDER BY ra.created_at DESC
  `).all();
  res.json(loved);
});

// GET /api/stats — quick counts for the UI
app.get('/api/stats', (req, res) => {
  const stats = db.prepare(`
    SELECT
      COUNT(CASE WHEN rating = 'loved' THEN 1 END) as loved,
      COUNT(CASE WHEN rating = 'interested' THEN 1 END) as interested,
      COUNT(CASE WHEN rating = 'pass' THEN 1 END) as passed,
      (SELECT MAX(batch_id) FROM recommendations) as batches
    FROM ratings
  `).get();
  res.json(stats);
});

const PORT = process.env.PORT || 3333;
app.listen(PORT, () => {
  console.log(`\n  Album Recommender running at http://localhost:${PORT}\n`);
  if (!process.env.ANTHROPIC_API_KEY) {
    console.warn('  WARNING: ANTHROPIC_API_KEY is not set. Set it before generating recommendations.\n');
  }
});
