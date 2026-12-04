// How each song sounds, for Home's Upbeat and Chill mixes. No outside
// service has a tempo for most of a personal library (Slovak rap, Japanese
// releases), and Jellyfin's genres say nothing about energy, so the app
// measures it itself: a ~30-second clip from the middle of the song is
// streamed from the user's own server at low quality, decoded and measured
// (loudness, how busy the beat is, brightness, tempo), then thrown away.
// Only a few numbers per song are kept, in IndexedDB. Songs the user
// listens to are measured, a few at a time, in the background.
import { isPowerSaver } from './settings.js';

const DB_NAME = 'triptych-audio';
const STORE = 'features';
const VERSION = 1;
const RETRY_FAILED_MS = 30 * 24 * 3600 * 1000;
const SAMPLE_RATE = 22050;
const FRAME = 1024;
const HOP = 512;
const CLIP_SECONDS = 30;
const CLIP_KBPS = 64;
const PAUSE_MS = 2500;

let dbPromise = null;
function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }).catch(() => null);
  }
  return dbPromise;
}

async function store(id, value) {
  const db = await openDb();
  if (!db) return;
  try {
    db.transaction(STORE, 'readwrite').objectStore(STORE).put({ v: VERSION, at: Date.now(), ...value }, id);
  } catch (err) { /* storage full or closed: measured again next time */ }
}

// Track id -> { loud, flux, bright, tempo } for every song measured so far
// (and { failed: true } for ones that couldn't be).
let cache = null;
export function loadFeatures() {
  if (!cache) {
    cache = openDb().then((db) => new Promise((resolve) => {
      const out = new Map();
      if (!db) return resolve(out);
      try {
        const req = db.transaction(STORE, 'readonly').objectStore(STORE).openCursor();
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) return resolve(out);
          const entry = cursor.value;
          if (entry?.v === VERSION && !(entry.failed && Date.now() - entry.at > RETRY_FAILED_MS)) out.set(String(cursor.key), entry);
          cursor.continue();
        };
        req.onerror = () => resolve(out);
      } catch (err) {
        resolve(out);
      }
    }));
  }
  return cache;
}

// In-place radix-2 FFT (re, im of length FRAME).
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k;
        const b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci;
        const ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
}

// Loudness (dB), onset strength (how busy/punchy), brightness (spectral
// centroid, 0-1) and tempo (BPM) of mono samples at SAMPLE_RATE.
export function measureSamples(samples) {
  const frames = Math.floor((samples.length - FRAME) / HOP);
  if (frames < 200) return null;
  const window = new Float32Array(FRAME).map((_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FRAME - 1)));
  const bins = FRAME / 2;
  const re = new Float32Array(FRAME);
  const im = new Float32Array(FRAME);
  let prev = new Float32Array(bins);
  let cur = new Float32Array(bins);
  const flux = new Float32Array(frames);
  let rmsSum = 0;
  let centroidSum = 0;
  let centroidFrames = 0;
  for (let f = 0; f < frames; f++) {
    const off = f * HOP;
    let energy = 0;
    for (let i = 0; i < FRAME; i++) {
      const s = samples[off + i];
      energy += s * s;
      re[i] = s * window[i];
      im[i] = 0;
    }
    rmsSum += Math.sqrt(energy / FRAME);
    fft(re, im);
    let magSum = 0;
    let weighted = 0;
    let rise = 0;
    for (let k = 1; k < bins; k++) {
      const mag = Math.log1p(100 * Math.hypot(re[k], im[k]));
      cur[k] = mag;
      magSum += mag;
      weighted += mag * k;
      const d = mag - prev[k];
      if (d > 0) rise += d;
    }
    flux[f] = f ? rise / bins : 0;
    if (magSum > 1e-3) { centroidSum += weighted / magSum / bins; centroidFrames++; }
    [prev, cur] = [cur, prev];
  }
  const rms = rmsSum / frames;
  if (rms < 1e-4) return null; // silence
  let fluxMean = 0;
  for (let f = 0; f < frames; f++) fluxMean += flux[f];
  fluxMean /= frames;

  // Tempo: the onset curve's strongest repeat between 70 and 180 BPM,
  // nudged towards ~120 so half/double-time guesses lose to the usual one.
  const fps = SAMPLE_RATE / HOP;
  const centred = flux.map((v) => v - fluxMean);
  let best = 0;
  let bestLag = 0;
  const minLag = Math.floor((60 * fps) / 180);
  const maxLag = Math.ceil((60 * fps) / 70);
  for (let lag = minLag; lag <= maxLag; lag++) {
    let sum = 0;
    for (let f = 0; f + lag < frames; f++) sum += centred[f] * centred[f + lag];
    const bpm = (60 * fps) / lag;
    const score = (sum / (frames - lag)) * Math.exp(-0.5 * (Math.log2(bpm / 120) / 0.9) ** 2);
    if (score > best) { best = score; bestLag = lag; }
  }
  return {
    loud: 20 * Math.log10(rms),
    flux: fluxMean,
    bright: centroidFrames ? centroidSum / centroidFrames : 0,
    tempo: bestLag ? Math.round((60 * fps) / bestLag) : 0
  };
}

async function fetchClip(url, maxBytes, signal) {
  const res = await fetch(url, { signal, cache: 'no-store' });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  const reader = res.body.getReader();
  const parts = [];
  let size = 0;
  while (size < maxBytes) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    size += value.length;
  }
  reader.cancel().catch(() => {});
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out.buffer;
}

async function measureTrack(clip) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 45000);
  try {
    const seconds = CLIP_SECONDS + clip.skipSeconds;
    const bytes = await fetchClip(clip.url, Math.round((seconds * CLIP_KBPS * 1000) / 8) + 32768, ctrl.signal);
    const ctx = new OfflineAudioContext(1, 1, SAMPLE_RATE);
    const audio = await ctx.decodeAudioData(bytes);
    const from = Math.min(Math.floor(clip.skipSeconds * SAMPLE_RATE), Math.max(0, audio.length - SAMPLE_RATE * 10));
    const length = Math.min(audio.length - from, CLIP_SECONDS * SAMPLE_RATE);
    const mono = new Float32Array(length);
    for (let c = 0; c < audio.numberOfChannels; c++) {
      const data = audio.getChannelData(c);
      for (let i = 0; i < length; i++) mono[i] += data[from + i] / audio.numberOfChannels;
    }
    return measureSamples(mono);
  } finally {
    clearTimeout(timer);
  }
}

// Measures `tracks` (most listened first) that aren't measured yet, one at
// a time. clipFor(track) -> { url, skipSeconds } or null to skip a song.
// Pauses while the app is hidden or saving battery; onUpdate() after each.
let running = false;
export async function measureInBackground(tracks, clipFor, onUpdate) {
  if (running || typeof OfflineAudioContext === 'undefined') return;
  running = true;
  try {
    const known = await loadFeatures();
    for (const track of tracks) {
      if (known.has(track.Id)) continue;
      const clip = clipFor(track);
      if (!clip) continue;
      while (document.visibilityState !== 'visible' || isPowerSaver()) await new Promise((r) => setTimeout(r, 15000));
      let value;
      try {
        value = (await measureTrack(clip)) || { failed: true };
      } catch (err) {
        if (err?.name === 'AbortError' || err instanceof TypeError) {
          // Network trouble (offline, server away): try again later.
          await new Promise((r) => setTimeout(r, 60000));
          continue;
        }
        value = { failed: true };
      }
      known.set(track.Id, { v: VERSION, at: Date.now(), ...value });
      store(track.Id, value);
      onUpdate?.();
      await new Promise((r) => setTimeout(r, PAUSE_MS));
    }
  } finally {
    running = false;
  }
}
