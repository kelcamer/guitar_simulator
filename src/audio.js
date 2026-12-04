// Web Audio guitar engine: Karplus-Strong plucked strings + optional crunch.

// Standard tuning, low -> high, as MIDI note numbers.
export const STRINGS = [
  { name: 'E', octave: 2, midi: 40 },
  { name: 'A', octave: 2, midi: 45 },
  { name: 'D', octave: 3, midi: 50 },
  { name: 'G', octave: 3, midi: 55 },
  { name: 'B', octave: 3, midi: 59 },
  { name: 'E', octave: 4, midi: 64 },
];

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
export const noteName = (midi) => NOTE_NAMES[midi % 12];
export const midiToFreq = (midi) => 440 * Math.pow(2, (midi - 69) / 12);

let ctx = null;
let input = null; // all notes feed into here
let crunch = false;
const bufferCache = new Map();

function buildGraph() {
  const dry = ctx.createGain();
  const wet = ctx.createWaveShaper();
  const wetGain = ctx.createGain();
  const out = ctx.createGain();
  const comp = ctx.createDynamicsCompressor();

  const curve = new Float32Array(1024);
  for (let i = 0; i < curve.length; i++) {
    const x = (i / (curve.length - 1)) * 2 - 1;
    curve[i] = Math.tanh(x * 6) * 0.8;
  }
  wet.curve = curve;
  wet.oversample = '4x';

  input = ctx.createGain();
  input.connect(dry);
  input.connect(wet);
  wet.connect(wetGain);
  dry.connect(out);
  wetGain.connect(out);
  out.connect(comp);
  comp.connect(ctx.destination);

  input._dry = dry;
  input._wet = wetGain;
  out.gain.value = 0.9;
  applyCrunch();
}

function applyCrunch() {
  if (!input) return;
  input._dry.gain.value = crunch ? 0 : 1;
  input._wet.gain.value = crunch ? 0.45 : 0;
}

export function setCrunch(on) {
  crunch = on;
  applyCrunch();
}

export function getCtx() {
  if (!ctx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    ctx = new AC();
    buildGraph();
  }
  if (ctx.state === 'suspended') ctx.resume();
  return ctx;
}

// Karplus-Strong: a noise burst circulating through an averaging delay line.
function pluckBuffer(midi) {
  const key = midi;
  if (bufferCache.has(key)) return bufferCache.get(key);
  const sr = ctx.sampleRate;
  const freq = midiToFreq(midi);
  const dur = 3;
  const n = Math.floor(sr * dur);
  const buf = ctx.createBuffer(1, n, sr);
  const d = buf.getChannelData(0);
  const N = Math.max(2, Math.round(sr / freq));
  const ring = new Float32Array(N);
  let prev = 0;
  for (let i = 0; i < N; i++) {
    // slightly low-passed noise = warmer pick attack
    const r = Math.random() * 2 - 1;
    prev = prev * 0.5 + r * 0.5;
    ring[i] = prev;
  }
  // higher notes die out a little faster, like real strings
  const decay = 0.9965 - Math.min(0.002, (freq / 1000) * 0.002);
  let idx = 0;
  for (let i = 0; i < n; i++) {
    const a = ring[idx];
    const b = ring[(idx + 1) % N];
    ring[idx] = ((a + b) / 2) * decay;
    d[i] = a;
    idx = (idx + 1) % N;
  }
  bufferCache.set(key, buf);
  return buf;
}

let noiseBuf = null;
function getNoise() {
  if (!noiseBuf) {
    const n = Math.floor(ctx.sampleRate * 0.2);
    noiseBuf = ctx.createBuffer(1, n, ctx.sampleRate);
    const d = noiseBuf.getChannelData(0);
    for (let i = 0; i < n; i++) d[i] = Math.random() * 2 - 1;
  }
  return noiseBuf;
}

/** Play one string. `when` is an AudioContext time. */
export function playNote(midi, { when = 0, velocity = 0.8, sustain = 2.2 } = {}) {
  const c = getCtx();
  const t = Math.max(when, c.currentTime);
  const src = c.createBufferSource();
  src.buffer = pluckBuffer(midi);
  const g = c.createGain();
  g.gain.setValueAtTime(velocity * 0.5, t);
  g.gain.setTargetAtTime(0.0001, t + sustain * 0.6, sustain * 0.25);
  src.connect(g);
  g.connect(input);
  src.start(t);
  src.stop(t + sustain + 1);
}

/** Muted "chck" percussive scratch, the rhythm-guitar chop. */
export function playMute(when = 0, velocity = 0.8) {
  const c = getCtx();
  const t = Math.max(when, c.currentTime);
  const src = c.createBufferSource();
  src.buffer = getNoise();
  const filter = c.createBiquadFilter();
  filter.type = 'bandpass';
  filter.frequency.value = 900;
  filter.Q.value = 1.2;
  const g = c.createGain();
  g.gain.setValueAtTime(velocity * 0.45, t);
  g.gain.exponentialRampToValueAtTime(0.0001, t + 0.07);
  src.connect(filter);
  filter.connect(g);
  g.connect(input);
  src.start(t);
  src.stop(t + 0.1);
}

/**
 * Strum a chord. `frets` has 6 entries (low E -> high E), -1 = not played.
 * direction: 'down' sweeps low->high, 'up' sweeps high->low.
 * Returns [{string, time}] so the UI can flash strings in sync.
 */
export function strum(frets, direction = 'down', { when = 0, velocity = 0.8, spread = 0.018, sustain = 2 } = {}) {
  const c = getCtx();
  const t0 = Math.max(when, c.currentTime);
  const order = [0, 1, 2, 3, 4, 5];
  if (direction === 'up') order.reverse();
  const hits = [];
  let k = 0;
  order.forEach((s) => {
    if (frets[s] < 0) return;
    const time = t0 + k * spread;
    // down strokes are a touch louder than up strokes
    const v = velocity * (direction === 'up' ? 0.78 - k * 0.01 : 1 - k * 0.01);
    playNote(STRINGS[s].midi + frets[s], { when: time, velocity: v, sustain });
    hits.push({ string: s, time });
    k++;
  });
  return hits;
}

export function getTime() {
  return getCtx().currentTime;
}

/**
 * Browsers (iOS Safari especially) only allow audio to start from a finished
 * tap/click/key press, not from pointerdown. Unlock on the first of those.
 */
export function installAudioUnlock() {
  const events = ['touchend', 'pointerup', 'click', 'keydown'];
  const unlock = () => {
    const c = getCtx();
    const b = c.createBuffer(1, 1, 22050);
    const src = c.createBufferSource();
    src.buffer = b;
    src.connect(c.destination);
    src.start(0);
    if (c.state === 'running') events.forEach((e) => window.removeEventListener(e, unlock, true));
    else c.resume().then(() => events.forEach((e) => window.removeEventListener(e, unlock, true)));
  };
  events.forEach((e) => window.addEventListener(e, unlock, true));
}
