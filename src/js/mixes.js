// Home's generated mixes, made from what this account listens to:
//   - Old gems: songs played a lot that haven't been played in 2+ months.
//   - Upbeat / Chill: the most and least energetic songs you play, measured
//     from the audio itself (audioFeatures.js).
//   - Scene mixes ("Asian", "Rap & Hip-Hop", "Rock"...): what you play most,
//     grouped by real genres -- Deezer's genres for the artist (recommend.js),
//     Japanese/Korean/Chinese script in titles and names, then Jellyfin's
//     own genre tags. Mostly songs you play, plus a few you haven't from the
//     same scene.
// Each mix changes once a day (seeded by the date), so the card and its
// page show the same songs.

const DAY_MS = 24 * 3600 * 1000;
const GEM_AGE_MS = 60 * DAY_MS;
const MIX_SIZE = 50;
const MIN_SONGS = 8;

// Deezer genre ids (api.deezer.com/genre) and Jellyfin genre words per scene,
// checked in this order (so "K-Pop" is Asian, not Pop).
const SCENES = [
  { key: 'asian', deezer: [16], words: /k-?pop|j-?pop|j-?rock|c-?pop|mandopop|cantopop|anime|city ?pop|vocaloid|visual kei|korean|japanese|chinese|asian/ },
  { key: 'rap', deezer: [116], words: /rap|hip.?hop|trap|drill|grime/ },
  { key: 'electronic', deezer: [113, 106], words: /electr|edm|house|techno|trance|dance|dubstep|drum.?(?:n|and).?bass|dnb|hardstyle/ },
  { key: 'rock', deezer: [152, 464, 85], words: /rock|metal|punk|grunge|core\b|alternative|indie/ },
  { key: 'rnb', deezer: [165, 169], words: /r&b|rnb|soul|funk/ },
  { key: 'latin', deezer: [197, 75], words: /latin|reggaeton|bachata|salsa|brazil|samba|cumbia/ },
  { key: 'jazz', deezer: [129, 153], words: /jazz|blues|swing/ },
  { key: 'classical', deezer: [98], words: /classical|orchestr|baroque|opera/ },
  { key: 'soundtrack', deezer: [173], words: /soundtrack|score|\bost\b|video ?game/ },
  { key: 'folk', deezer: [466, 84], words: /folk|country|acoustic|singer.?songwriter/ },
  { key: 'reggae', deezer: [144], words: /reggae|\bdub\b|\bska\b|dancehall/ },
  { key: 'pop', deezer: [132], words: /pop/ }
];
export const SCENE_KEYS = SCENES.map((s) => s.key);
const CJK = /[぀-ヿ㐀-䶿一-鿿가-힯ᄀ-ᇿ]/;

function hashString(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}

function seededRandom(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// `count` items picked without repeats, likelier the heavier they are.
function weightedSample(items, weightOf, count, random) {
  const keyed = items.map((it) => ({ it, k: random() ** (1 / Math.max(1e-6, weightOf(it))) }));
  keyed.sort((a, b) => b.k - a.k);
  return keyed.slice(0, count).map((x) => x.it);
}

function shuffled(items, random) {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// Each value's rank among `values`, 0 (lowest) to 1 (highest).
function ranks(values) {
  const order = values.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0]);
  const out = new Array(values.length);
  order.forEach(([, i], r) => { out[i] = values.length > 1 ? r / (values.length - 1) : 0.5; });
  return out;
}

function sceneFromDeezer(shares) {
  let best = null;
  let bestShare = 0;
  for (const scene of SCENES) {
    const share = scene.deezer.reduce((sum, id) => sum + (shares[id] || 0), 0);
    if (share > bestShare) { best = scene.key; bestShare = share; }
  }
  return bestShare >= 0.35 ? best : null;
}

function sceneFromGenres(genres) {
  const text = (genres || []).join(' | ').toLowerCase();
  if (!text) return null;
  return SCENES.find((s) => s.words.test(text))?.key || null;
}

// tracks: the whole library; listenedSeconds: Map id -> seconds heard;
// features: Map id -> audio measurements; artistGenres: Map artist key ->
// Deezer genre shares; artistKeysOf(track) -> artist keys.
// Returns [{ key, kind: 'old-gems'|'upbeat'|'chill'|'scene', scene?, tracks }].
export function buildMixes({ tracks, listenedSeconds, features, artistGenres, artistKeysOf, now = new Date() }) {
  const day = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}`;
  const rng = (key) => seededRandom(hashString(`${day}:${key}`));
  const affinity = new Map();
  for (const tr of tracks) {
    const plays = tr.UserData?.PlayCount || 0;
    const heard = (listenedSeconds.get(tr.Id) || 0) / 180;
    const a = Math.max(plays, heard) + (tr.UserData?.IsFavorite ? 2 : 0);
    if (a > 0) affinity.set(tr.Id, a);
  }
  const listened = tracks.filter((tr) => affinity.has(tr.Id));
  const weight = (tr) => affinity.get(tr.Id) || 0.5;
  const mixes = [];

  // Old gems.
  const lastPlayed = (tr) => Date.parse(tr.UserData?.LastPlayedDate || '') || 0;
  const gems = listened
    .filter((tr) => affinity.get(tr.Id) >= 3 && lastPlayed(tr) && now - lastPlayed(tr) > GEM_AGE_MS)
    .sort((a, b) => weight(b) - weight(a))
    .slice(0, MIX_SIZE * 2);
  if (gems.length >= MIN_SONGS) mixes.push({ key: 'old-gems', kind: 'old-gems', tracks: weightedSample(gems, weight, MIX_SIZE, rng('old-gems')) });

  // Upbeat / Chill, ranked against the user's own songs.
  const measured = listened.filter((tr) => { const f = features.get(tr.Id); return f && !f.failed; });
  if (measured.length >= 20) {
    const fs = measured.map((tr) => features.get(tr.Id));
    const fluxR = ranks(fs.map((f) => f.flux));
    const loudR = ranks(fs.map((f) => f.loud));
    const brightR = ranks(fs.map((f) => f.bright));
    const energy = measured.map((tr, i) => ({
      tr,
      tempo: fs[i].tempo,
      e: 0.35 * fluxR[i] + 0.3 * loudR[i] + 0.15 * brightR[i] + 0.2 * Math.min(1, Math.max(0, (fs[i].tempo - 70) / 80))
    })).sort((a, b) => b.e - a.e);
    const cut = Math.max(MIN_SONGS, Math.round(energy.length * 0.3));
    const upbeat = energy.slice(0, cut).filter((x) => x.tempo >= 95).map((x) => x.tr);
    const chill = energy.slice(-cut).filter((x) => x.e < 0.45).map((x) => x.tr);
    if (upbeat.length >= MIN_SONGS) mixes.push({ key: 'upbeat', kind: 'upbeat', tracks: weightedSample(upbeat, weight, MIX_SIZE, rng('upbeat')) });
    if (chill.length >= MIN_SONGS) mixes.push({ key: 'chill', kind: 'chill', tracks: weightedSample(chill, weight, MIX_SIZE, rng('chill')) });
  }

  // Scenes. An artist with Japanese/Korean/Chinese script on a fair share of
  // their songs (or in their name) is Asian even when a title is in English.
  const scriptShare = new Map();
  for (const tr of tracks) {
    const cjk = CJK.test(`${tr.Name || ''} ${tr.Album || ''} ${(tr.Artists || []).join(' ')}`);
    for (const key of artistKeysOf(tr)) {
      const s = scriptShare.get(key) || { cjk: 0, n: 0 };
      s.n++;
      if (cjk) s.cjk++;
      scriptShare.set(key, s);
    }
  }
  const sceneOf = (tr) => {
    const keys = artistKeysOf(tr);
    if (CJK.test(`${tr.Name || ''} ${(tr.Artists || []).join(' ')}`)) return 'asian';
    if (keys.some((k) => { const s = scriptShare.get(k); return s && s.cjk / s.n >= 0.15; })) return 'asian';
    const shares = {};
    let any = false;
    for (const k of keys) {
      const g = artistGenres.get(k);
      if (!g) continue;
      any = true;
      for (const [id, v] of Object.entries(g)) shares[id] = (shares[id] || 0) + v / keys.length;
    }
    return (any && sceneFromDeezer(shares)) || sceneFromGenres(tr.Genres);
  };
  const byScene = new Map();
  for (const tr of tracks) {
    const scene = sceneOf(tr);
    if (!scene) continue;
    const entry = byScene.get(scene) || { listened: [], fresh: [], weight: 0 };
    if (affinity.has(tr.Id)) { entry.listened.push(tr); entry.weight += affinity.get(tr.Id); } else entry.fresh.push(tr);
    byScene.set(scene, entry);
  }
  [...byScene.entries()]
    .filter(([, e]) => e.listened.length >= MIN_SONGS)
    .sort((a, b) => b[1].weight - a[1].weight)
    .slice(0, 4)
    .forEach(([scene, e]) => {
      const random = rng(`scene:${scene}`);
      // Fresh picks lean to artists already loved in this scene.
      const loved = new Set(e.listened.flatMap(artistKeysOf));
      const fresh = weightedSample(e.fresh, (tr) => (artistKeysOf(tr).some((k) => loved.has(k)) ? 3 : 1), Math.round(MIX_SIZE * 0.3), random);
      const known = weightedSample(e.listened, weight, MIX_SIZE - fresh.length, random);
      mixes.push({ key: `scene:${scene}`, kind: 'scene', scene, tracks: shuffled([...known, ...fresh], random) });
    });

  return mixes;
}
