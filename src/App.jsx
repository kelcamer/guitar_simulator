import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  STRINGS,
  getCtx,
  noteName,
  playMute,
  playNote,
  setCrunch,
  strum,
} from './audio.js';

const FRETS = 12;
const INLAYS = [3, 5, 7, 9];
const STEPS = 16;
// string indexes top -> bottom (0 = low E)
const PLAYER_ORDER = [5, 4, 3, 2, 1, 0]; // low E at the bottom
const DEFAULT_ORDER = [0, 1, 2, 3, 4, 5]; // low E on top

// frets from low E -> high E, -1 = string not played
const CHORDS = {
  E: [0, 2, 2, 1, 0, 0],
  Em: [0, 2, 2, 0, 0, 0],
  E7: [0, 2, 0, 1, 0, 0],
  A: [-1, 0, 2, 2, 2, 0],
  Am: [-1, 0, 2, 2, 1, 0],
  A7: [-1, 0, 2, 0, 2, 0],
  D: [-1, -1, 0, 2, 3, 2],
  Dm: [-1, -1, 0, 2, 3, 1],
  D7: [-1, -1, 0, 2, 1, 2],
  G: [3, 2, 0, 0, 0, 3],
  C: [-1, 3, 2, 0, 1, 0],
  F: [1, 3, 3, 2, 1, 1],
  Bm: [-1, 2, 4, 4, 3, 2],
  E5: [0, 2, 2, -1, -1, -1],
  F5: [1, 3, 3, -1, -1, -1],
  G5: [3, 5, 5, -1, -1, -1],
  A5: [-1, 0, 2, 2, -1, -1],
  B5: [-1, 2, 4, 4, -1, -1],
  C5: [-1, 3, 5, 5, -1, -1],
  D5: [-1, -1, 0, 2, 3, -1],
};
const CHORD_NAMES = Object.keys(CHORDS);

// Step states: '' rest · D down · A accented down · U up · X muted chop
const CYCLE = ['', 'D', 'U', 'A', 'X'];
const SYMBOL = { '': '·', D: '↓', U: '↑', A: '⇓', X: '✕' };
const STEP_LABEL = ['1', 'e', '&', 'a', '2', 'e', '&', 'a', '3', 'e', '&', 'a', '4', 'e', '&', 'a'];

const mk = (obj) => {
  const p = Array(STEPS).fill('');
  Object.entries(obj).forEach(([i, v]) => (p[i] = v));
  return p;
};

const PRESETS = {
  'Pop Rock': mk({ 0: 'A', 4: 'D', 6: 'U', 10: 'U', 12: 'D', 14: 'U' }),
  'Rock Anthem': mk({ 0: 'A', 2: 'D', 4: 'D', 6: 'D', 8: 'A', 10: 'D', 12: 'D', 14: 'D' }),
  'Backbeat Chop': mk({ 0: 'A', 2: 'D', 4: 'X', 8: 'A', 10: 'D', 12: 'X', 14: 'U' }),
  'Metal Gallop': mk({ 0: 'A', 3: 'D', 4: 'D', 8: 'A', 11: 'D', 12: 'D' }),
  'Folk Strum': mk({ 0: 'D', 4: 'D', 6: 'U', 10: 'U', 12: 'D', 14: 'U' }),
  'Reggae Skank': mk({ 2: 'U', 6: 'U', 10: 'U', 14: 'U' }),
  'Punk 8ths': mk({ 0: 'A', 2: 'D', 4: 'D', 6: 'D', 8: 'D', 10: 'D', 12: 'D', 14: 'D' }),
  'Empty': mk({}),
};

const STORE_KEY = 'guitar-sim-saved-strums';
const loadSaved = () => {
  try {
    return JSON.parse(localStorage.getItem(STORE_KEY)) || {};
  } catch {
    return {};
  }
};

export default function App() {
  const [pattern, setPattern] = useState(PRESETS['Pop Rock']);
  const [progression, setProgression] = useState(['G', 'D', 'Em', 'C']);
  const [bars, setBars] = useState(4);
  const [bpm, setBpm] = useState(110);
  const [spread, setSpread] = useState(18); // ms between strings
  const [crunch, setCrunchOn] = useState(false);
  const [activeChord, setActiveChord] = useState('G');
  const [playing, setPlaying] = useState(false);
  const [pos, setPos] = useState({ step: -1, bar: 0 });
  const [vib, setVib] = useState({}); // string index -> counter, for animation
  const [saved, setSaved] = useState(loadSaved);
  const [saveName, setSaveName] = useState('');
  const [perspective, setPerspective] = useState(() => {
    try {
      return localStorage.getItem('guitar-sim-perspective-v2') === 'player' ? 'player' : 'default';
    } catch {
      return 'default';
    }
  });
  const choosePerspective = (v) => {
    setPerspective(v);
    try {
      localStorage.setItem('guitar-sim-perspective-v2', v);
    } catch {}
  };
  const [lastNote, setLastNote] = useState('Click or drag across the strings!');

  // refs so the audio scheduler always reads fresh values
  const live = useRef({});
  live.current = { pattern, progression, bars, bpm, spread, activeChord };
  const sched = useRef({ timer: null, next: 0, step: 0, bar: 0 });
  const timeouts = useRef(new Set());

  const later = useCallback((fn, ms) => {
    const id = setTimeout(() => {
      timeouts.current.delete(id);
      fn();
    }, Math.max(0, ms));
    timeouts.current.add(id);
  }, []);

  // vib[s] > 0 while string s rings visually; `gen` lets a newer pluck cancel an older fade-out
  const gen = useRef({});
  const flash = useCallback((s) => {
    const g = (gen.current[s] = (gen.current[s] || 0) + 1);
    setVib((v) => ({ ...v, [s]: g }));
    setTimeout(() => {
      if (gen.current[s] === g) setVib((v) => ({ ...v, [s]: 0 }));
    }, 700);
  }, []);

  /* ---------- manual play ---------- */
  const pluck = useCallback(
    (s, fret) => {
      const midi = STRINGS[s].midi + fret;
      playNote(midi, { velocity: 0.85 });
      flash(s);
      setLastNote(`${noteName(midi)} · string ${6 - s} · fret ${fret}`);
    },
    [flash]
  );

  // After a manual strum/chord click, keep showing that chord for a few seconds
  // even while the loop is playing (otherwise the board snaps back to the loop's chord).
  const [manual, setManual] = useState(false);
  const manualTimer = useRef(null);
  const holdManual = useCallback(() => {
    setManual(true);
    clearTimeout(manualTimer.current);
    manualTimer.current = setTimeout(() => setManual(false), 3000);
  }, []);
  useEffect(() => () => clearTimeout(manualTimer.current), []);

  const doStrum = useCallback(
    (chordName, dir, opts = {}) => {
      holdManual();
      const c = getCtx();
      const frets = CHORDS[chordName];
      const hits = strum(frets, dir, { spread: live.current.spread / 1000, ...opts });
      hits.forEach((h) => later(() => flash(h.string), (h.time - c.currentTime) * 1000));
    },
    [flash, later, holdManual]
  );

  /* ---------- sequencer ---------- */
  const tick = useCallback(() => {
    const c = getCtx();
    const s = sched.current;
    while (s.next < c.currentTime + 0.12) {
      const L = live.current;
      const prog = L.progression.slice(0, L.bars);
      const chordName = prog[s.bar % prog.length];
      const act = L.pattern[s.step];
      const at = s.next;
      const stepNow = s.step;
      const barNow = s.bar % prog.length;
      if (act === 'D' || act === 'A' || act === 'U') {
        const hits = strum(CHORDS[chordName], act === 'U' ? 'up' : 'down', {
          when: at,
          velocity: act === 'A' ? 1 : 0.7,
          spread: L.spread / 1000,
          sustain: 1.6,
        });
        hits.forEach((h) => later(() => flash(h.string), (h.time - c.currentTime) * 1000));
      } else if (act === 'X') {
        playMute(at, 0.8);
        CHORDS[chordName].forEach((f, i) => f >= 0 && later(() => flash(i), (at - c.currentTime) * 1000));
      }
      later(() => setPos({ step: stepNow, bar: barNow }), (at - c.currentTime) * 1000);
      s.step += 1;
      if (s.step >= STEPS) {
        s.step = 0;
        s.bar = (s.bar + 1) % prog.length;
      }
      s.next += 60 / L.bpm / 4;
    }
  }, [flash, later]);

  const start = useCallback(() => {
    const c = getCtx();
    const s = sched.current;
    s.next = c.currentTime + 0.08;
    s.step = 0;
    s.bar = 0;
    clearInterval(s.timer);
    s.timer = setInterval(tick, 25);
    setPlaying(true);
  }, [tick]);

  const stop = useCallback(() => {
    clearInterval(sched.current.timer);
    timeouts.current.forEach(clearTimeout);
    timeouts.current.clear();
    setPlaying(false);
    setPos({ step: -1, bar: 0 });
  }, []);

  useEffect(() => stop, [stop]);
  useEffect(() => setCrunch(crunch), [crunch]);

  /* ---------- keyboard ---------- */
  useEffect(() => {
    const onKey = (e) => {
      const tag = e.target.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
      if (e.code === 'Space') {
        e.preventDefault();
        playing ? stop() : start();
      } else if (e.code === 'ArrowDown') {
        e.preventDefault();
        doStrum(live.current.activeChord, 'down');
      } else if (e.code === 'ArrowUp') {
        e.preventDefault();
        doStrum(live.current.activeChord, 'up');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [playing, start, stop, doStrum]);

  /* ---------- pattern editing ---------- */
  const cycleStep = (i, dir = 1) =>
    setPattern((p) => {
      const n = [...p];
      n[i] = CYCLE[(CYCLE.indexOf(n[i]) + dir + CYCLE.length) % CYCLE.length];
      return n;
    });

  const randomize = () =>
    setPattern(
      Array.from({ length: STEPS }, (_, i) => {
        const strong = i % 4 === 0;
        const r = Math.random();
        if (strong) return r < 0.7 ? 'A' : 'D';
        if (i % 2 === 0) return r < 0.6 ? 'D' : r < 0.75 ? 'X' : '';
        return r < 0.2 ? 'U' : '';
      })
    );

  const saveCurrent = () => {
    const name = saveName.trim();
    if (!name) return;
    const next = { ...saved, [name]: pattern };
    setSaved(next);
    localStorage.setItem(STORE_KEY, JSON.stringify(next));
    setSaveName('');
  };
  const deleteSaved = (name) => {
    const { [name]: _, ...rest } = saved;
    setSaved(rest);
    localStorage.setItem(STORE_KEY, JSON.stringify(rest));
  };

  const setSlot = (i, chord) =>
    setProgression((p) => {
      const n = [...p];
      n[i] = chord;
      return n;
    });

  const shownChord = !manual && playing && pos.step >= 0 ? progression[pos.bar] : activeChord;

  return (
    <div className="app">
      <header>
        <h1>🎸 Guitar Simulator</h1>
        <p>Pluck the strings, then build a strum pattern and rock out.</p>
      </header>

      <section className="card">
        <div className="card-head">
          <h2>Fretboard</h2>
          <div className="persp-toggle" role="radiogroup" aria-label="Fretboard perspective">
            <button
              role="radio"
              aria-checked={perspective === 'player'}
              className={perspective === 'player' ? 'on' : ''}
              onClick={() => choosePerspective('player')}
            >
              Player's Perspective
            </button>
            <button
              role="radio"
              aria-checked={perspective === 'default'}
              className={perspective === 'default' ? 'on' : ''}
              onClick={() => choosePerspective('default')}
            >
              Default Perspective
            </button>
          </div>
          <div className="readout" aria-live="polite">{lastNote}</div>
        </div>
        <Fretboard chord={CHORDS[shownChord]} chordName={shownChord} vib={vib} onPluck={pluck} order={perspective === 'player' ? PLAYER_ORDER : DEFAULT_ORDER} />
        <div className="row">
          <span className="label">Chord</span>
          <div className="chips">
            {CHORD_NAMES.map((n) => (
              <button
                key={n}
                className={'chip' + (n === activeChord ? ' on' : '')}
                onClick={() => {
                  setActiveChord(n);
                  doStrum(n, 'down');
                }}
              >
                {n}
              </button>
            ))}
          </div>
        </div>
        <div className="row">
          <button className="btn" onClick={() => doStrum(activeChord, 'down')}>↓ Strum down</button>
          <button className="btn" onClick={() => doStrum(activeChord, 'up')}>↑ Strum up</button>
          <label className="toggle">
            <input type="checkbox" checked={crunch} onChange={(e) => setCrunchOn(e.target.checked)} />
            Crunch (overdrive)
          </label>
          <span className="hint">Tip: ↑ / ↓ arrow keys strum, Space plays the pattern.</span>
        </div>
      </section>

      <section className="card">
        <div className="card-head">
          <h2>Custom Strum Builder</h2>
          <button className={'btn big ' + (playing ? 'stop' : 'go')} onClick={playing ? stop : start}>
            {playing ? '■ Stop' : '▶ Play'}
          </button>
        </div>

        <div className="row">
          <span className="label">Pattern</span>
          <div className="chips">
            {Object.keys(PRESETS).map((n) => (
              <button key={n} className="chip" onClick={() => setPattern(PRESETS[n])}>
                {n}
              </button>
            ))}
            <button className="chip dice" onClick={randomize}>🎲 Random</button>
          </div>
        </div>

        <div className="steps" role="group" aria-label="Strum pattern, 16 steps">
          {pattern.map((v, i) => (
            <div key={i} className={'stepcol' + (i % 4 === 0 ? ' beat' : '')}>
              <button
                className={'step s-' + (v || 'rest') + (pos.step === i ? ' now' : '')}
                onClick={() => cycleStep(i)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  cycleStep(i, -1);
                }}
                aria-label={`Step ${STEP_LABEL[i]}: ${v || 'rest'}`}
              >
                {SYMBOL[v]}
              </button>
              <span className="steplabel">{STEP_LABEL[i]}</span>
            </div>
          ))}
        </div>
        <p className="legend">
          Click a step to cycle: <b>·</b> rest → <b>↓</b> down → <b>↑</b> up → <b>⇓</b> accent → <b>✕</b> muted chop.
          Right-click goes backwards.
        </p>

        <div className="row">
          <span className="label">Chords</span>
          <div className="prog">
            {progression.map((c, i) => (
              <div
                key={i}
                className={'slot' + (i >= bars ? ' off' : '') + (playing && pos.bar === i ? ' now' : '')}
              >
                <span>Bar {i + 1}</span>
                <select value={c} onChange={(e) => setSlot(i, e.target.value)}>
                  {CHORD_NAMES.map((n) => (
                    <option key={n}>{n}</option>
                  ))}
                </select>
              </div>
            ))}
          </div>
          <label className="inline">
            Loop
            <select value={bars} onChange={(e) => setBars(+e.target.value)}>
              {[1, 2, 3, 4].map((n) => (
                <option key={n} value={n}>{n} bar{n > 1 ? 's' : ''}</option>
              ))}
            </select>
          </label>
        </div>

        <div className="row sliders">
          <label className="slider">
            Tempo <b>{bpm} BPM</b>
            <input type="range" min="50" max="200" value={bpm} onChange={(e) => setBpm(+e.target.value)} />
          </label>
          <label className="slider">
            Strum speed <b>{spread} ms</b>
            <input type="range" min="2" max="60" value={spread} onChange={(e) => setSpread(+e.target.value)} />
          </label>
        </div>

        <div className="row">
          <span className="label">Save</span>
          <input
            className="text"
            placeholder="Name your strum…"
            value={saveName}
            onChange={(e) => setSaveName(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && saveCurrent()}
          />
          <button className="btn" onClick={saveCurrent} disabled={!saveName.trim()}>💾 Save</button>
          <div className="chips">
            {Object.keys(saved).map((n) => (
              <span key={n} className="chip saved">
                <button onClick={() => setPattern(saved[n])}>{n}</button>
                <button className="x" onClick={() => deleteSaved(n)} aria-label={`Delete ${n}`}>×</button>
              </span>
            ))}
          </div>
        </div>
      </section>

      <footer className="build">Build {__BUILD__} · {perspective === 'player' ? "player's perspective" : 'default perspective'}</footer>
    </div>
  );
}

function Fretboard({ chord, chordName, vib, onPluck, order }) {
  const board = useRef(null);
  const last = useRef(null);

  // Pluck whatever cell is under the pointer (works for mouse drag + touch drag).
  const hit = (x, y, force) => {
    const el = document.elementFromPoint(x, y)?.closest?.('[data-s]');
    if (!el || !board.current?.contains(el)) {
      last.current = null;
      return;
    }
    const key = el.dataset.s + ':' + el.dataset.f;
    if (!force && last.current === el.dataset.s) return; // one pluck per string while dragging
    last.current = el.dataset.s;
    onPluck(+el.dataset.s, +el.dataset.f);
    void key;
  };

  const down = useRef(false);
  const frets = Array.from({ length: FRETS + 1 }, (_, i) => i);

  return (
    <div className="boardwrap">
      <div className="fretnums">
        <span className="tuning" />
        {frets.map((f) => (
          <span key={f}>{f === 0 ? '' : f}</span>
        ))}
      </div>
      <div
        className="board"
        ref={board}
        onPointerDown={(e) => {
          down.current = true;
          last.current = null;
          hit(e.clientX, e.clientY, true);
        }}
        onPointerMove={(e) => down.current && hit(e.clientX, e.clientY, false)}
        onPointerUp={() => {
          down.current = false;
          last.current = null;
        }}
        onPointerLeave={() => {
          down.current = false;
          last.current = null;
        }}
        onPointerCancel={() => (down.current = false)}
      >
        {order.map((s) => (
          <div className="string-row" key={s}>
            <span className="tuning" title={`String ${6 - s}`}>
              {STRINGS[s].name}
              <sub>{STRINGS[s].octave}</sub>
            </span>
            {frets.map((f) => {
              const inChord = chord[s] === f;
              const muted = chord[s] < 0 && f === 0;
              return (
                <div
                  key={f}
                  className={'cell' + (f === 0 ? ' open' : '')}
                  data-s={s}
                  data-f={f}
                  title={`${noteName(STRINGS[s].midi + f)}`}
                >
                  <span
                    key={vib[s] || 0}
                    className={'wire' + (vib[s] ? ' vib' : '')}
                    style={{ height: 1.5 + (5 - s) * 0.5 + 'px' }}
                  />
                  {inChord && <b className={'dot' + (f === 0 ? ' ring' : '')}>{f === 0 ? '' : f}</b>}
                  {muted && <b className="mute">×</b>}
                </div>
              );
            })}
          </div>
        ))}
      </div>
      <div className="markers" aria-hidden="true">
        <span className="tuning" />
        {frets.map((f) => (
          <span key={f} className="mk">
            {INLAYS.includes(f) && <i className="marker" />}
            {f === 12 && (
              <>
                <i className="marker" />
                <i className="marker" />
              </>
            )}
          </span>
        ))}
      </div>
      <div className="chordtag">Showing: <b>{chordName}</b></div>
    </div>
  );
}
