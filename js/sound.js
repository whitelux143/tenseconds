// 効果音。音源ファイルがあればそれを、なければ内蔵の電子音を鳴らす。
// 音の失敗でゲームを止めないよう、例外はすべてここで受け止める。
import { SOUND_FILES } from "./sound-config.js";

const KEY = "tenseconds:sound";
let pref = { chosen: false, on: false, volume: 0.7 };
try { pref = { ...pref, ...JSON.parse(localStorage.getItem(KEY) || "{}") }; } catch { /* 保存不可の端末 */ }

let ctx = null;
let master = null;
let blocked = false; // 計測中は true
const buffers = {};
const playing = new Set();

const save = () => { try { localStorage.setItem(KEY, JSON.stringify(pref)); } catch { /* 無視 */ } };
const applyVolume = () => { if (master) master.gain.value = pref.on ? pref.volume : 0; };

function unlock() {
  if (!pref.on) return;
  try {
    if (!ctx) {
      ctx = new (window.AudioContext || window.webkitAudioContext)();
      master = ctx.createGain();
      master.connect(ctx.destination);
      applyVolume();
      loadFiles();
    }
    if (ctx.state !== "running") ctx.resume().catch(() => {});
  } catch { ctx = null; }
}
// スマホは「画面に触れたとき」しか音を始められない
document.addEventListener("pointerdown", unlock, { capture: true });
document.addEventListener("click", unlock, { capture: true });

function loadFiles() {
  for (const [name, url] of Object.entries(SOUND_FILES)) {
    if (!url) continue;
    fetch(url)
      .then((r) => (r.ok ? r.arrayBuffer() : null))
      .then((data) => data && ctx.decodeAudioData(data))
      .then((buf) => { if (buf) buffers[name] = buf; })
      .catch(() => { /* 音源なし → 内蔵音 */ });
  }
}

function track(node, stopAt) {
  playing.add(node);
  node.onended = () => playing.delete(node);
  if (stopAt) node.stop(stopAt);
}

function tone(freq, at, len, { type = "triangle", gain = 0.35, to = null } = {}) {
  const t = ctx.currentTime + at;
  const osc = ctx.createOscillator();
  const g = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t);
  if (to) osc.frequency.exponentialRampToValueAtTime(to, t + len);
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(gain, t + 0.008);
  g.gain.exponentialRampToValueAtTime(0.0001, t + len);
  osc.connect(g).connect(master);
  osc.start(t);
  track(osc, t + len + 0.02);
}

function drum(at, len, gain) {
  const t = ctx.currentTime + at;
  const n = Math.floor(ctx.sampleRate * len);
  const buf = ctx.createBuffer(1, n, ctx.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < n; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / n) ** 2;
  const src = ctx.createBufferSource();
  const g = ctx.createGain();
  const f = ctx.createBiquadFilter();
  f.type = "bandpass"; f.frequency.value = 320; f.Q.value = 0.6;
  g.gain.value = gain;
  src.buffer = buf;
  src.connect(f).connect(g).connect(master);
  src.start(t);
  track(src);
}

const builtin = {
  tap: () => tone(660, 0, 0.09, { gain: 0.2 }),
  count: () => tone(523, 0, 0.16),
  stop: () => { tone(880, 0, 0.28, { type: "square", gain: 0.18, to: 440 }); drum(0, 0.12, 0.9); },
  saved: () => [659, 784, 1047].forEach((f, i) => tone(f, i * 0.12, 0.3, { gain: 0.25 })),
  drumroll: () => { for (let i = 0; i < 80; i++) drum(i * 0.05, 0.07, 0.35 + (i / 80) * 1.1); },
  fanfare: () => {
    [[523, 0, 0.16], [523, 0.18, 0.16], [523, 0.36, 0.16], [659, 0.54, 0.42], [523, 1.0, 0.2], [659, 1.22, 0.2]]
      .forEach(([f, a, l]) => { tone(f, a, l, { type: "sawtooth", gain: 0.16 }); tone(f * 1.5, a, l, { gain: 0.14 }); });
    [523, 659, 784, 1047].forEach((f) => tone(f, 1.46, 1.6, { type: "sawtooth", gain: 0.11 }));
    drum(1.46, 0.6, 1.2);
  }
};

export const sound = {
  get chosen() { return pref.chosen; },
  get on() { return pref.on; },
  get volume() { return pref.volume; },
  choose(on) { pref.chosen = true; this.setOn(on); },
  setOn(on) { pref.on = on; save(); applyVolume(); if (on) unlock(); else this.stopAll(); },
  setVolume(v) { pref.volume = Math.min(1, Math.max(0, v)); save(); applyVolume(); },

  play(name) {
    if (blocked || !pref.on || !ctx || ctx.state !== "running") return;
    try {
      if (buffers[name]) {
        const src = ctx.createBufferSource();
        src.buffer = buffers[name];
        src.connect(master);
        src.start();
        track(src);
      } else {
        builtin[name]();
      }
    } catch { /* 音の失敗は無視 */ }
  },
  stopAll() {
    for (const n of playing) { try { n.stop(); } catch { /* 停止済み */ } }
    playing.clear();
  },
  // 計測中の無音：鳴っている音を止め、解除まで新しい音も出さない
  silence(on) { blocked = on; if (on) this.stopAll(); }
};
