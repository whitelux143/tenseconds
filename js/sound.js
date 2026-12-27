// 効果音とBGM。
// 再生にはWeb Audioを使う。iPhoneでは<audio>の音量をページ側から変えられず、
// BGMと効果音の音量を別々にできないため。
// 音の失敗でゲームを止めないよう、例外はすべてここで受け止める。
import { SOUND_FILES, BGM_FILES } from "./sound-config.js?v=3";

let KEY = "tenseconds:sound";
// on・volume は効果音、bgm・bgmVolume はBGM
let pref = { chosen: false, on: false, volume: 0.7, bgm: false, bgmVolume: 0.4 };

let ctx = null;
let sfxBus = null;
let bgmBus = null;
let testBus = null;
let blocked = false;   // 計測中は true
let onlyVenue = false; // 会場モード：この端末ではBGMと発表音を鳴らさない
const buffers = {};
const playing = new Set();

let scene = null;      // 今の場面に合うBGM
let bgm = null;        // 再生中 { name, src }
let bgmBuf = null;     // メモリ節約のため、今の1曲だけ持つ { name, buffer }
let bgmLoading = null;
let bgmRetryAt = 0;
const bgmMissing = new Set();

const save = () => { try { localStorage.setItem(KEY, JSON.stringify(pref)); } catch { /* 保存不可の端末 */ } };
const wanted = () => pref.on || pref.bgm;

// iPhoneの消音モード対策。何も指定しないとWeb Audioは「環境音」扱いになり、
// 消音モードで無音になる。「再生」扱いにすると、対応するiOSでは消音モードでも鳴る。
function setSession(play) {
  try { if (navigator.audioSession) navigator.audioSession.type = play ? "playback" : "auto"; } catch { /* 非対応 */ }
}

function applyVolume() {
  if (!ctx) return;
  sfxBus.gain.value = pref.on ? pref.volume : 0;
  bgmBus.gain.value = pref.bgm ? pref.bgmVolume : 0;
  testBus.gain.value = Math.max(pref.volume, 0.3);
}

function build() {
  ctx = new (window.AudioContext || window.webkitAudioContext)();
  const bus = () => { const g = ctx.createGain(); g.connect(ctx.destination); return g; };
  sfxBus = bus(); bgmBus = bus(); testBus = bus();
  applyVolume();
  ctx.onstatechange = () => { if (ctx?.state === "running") syncBgm(); };
  loadFiles();
}

function unlock() {
  if (!wanted()) return;
  try {
    setSession(true);
    if (!ctx) build();
    if (ctx.state !== "running") ctx.resume().catch(() => {});
  } catch { ctx = null; }
}
// スマホは「画面に触れたとき」しか音を始められない
document.addEventListener("pointerdown", unlock, { capture: true });
document.addEventListener("click", unlock, { capture: true });
// 画面を離れたら止め、戻ったら再開を試みる（だめなら次に触れたとき）
document.addEventListener("visibilitychange", () => {
  if (!ctx) return;
  if (document.hidden) ctx.suspend().catch(() => {});
  else if (wanted()) ctx.resume().catch(() => {});
});

async function fetchAudio(url) {
  const r = await fetch(url, { cache: "no-cache" }); // 差し替えた音源をすぐ反映する
  if (!r.ok) return null;
  return ctx.decodeAudioData(await r.arrayBuffer());
}
function loadFiles() {
  for (const [name, url] of Object.entries(SOUND_FILES)) {
    if (url && !buffers[name]) fetchAudio(url).then((b) => { if (b) buffers[name] = b; }).catch(() => { /* なし → 内蔵音 */ });
  }
}

// ---------- BGM ----------
function stopBgm() {
  if (!bgm) return;
  try { bgm.src.stop(); } catch { /* 停止済み */ }
  bgm = null;
}
function syncBgm() {
  const name = !blocked && pref.bgm && !onlyVenue && ctx?.state === "running" ? scene : null;
  if (!name || bgmMissing.has(name)) return stopBgm();
  if (bgm?.name === name) return;
  stopBgm();
  if (bgmBuf?.name === name) {
    try {
      const src = ctx.createBufferSource();
      const fade = ctx.createGain();
      fade.gain.setValueAtTime(0.0001, ctx.currentTime);
      fade.gain.linearRampToValueAtTime(1, ctx.currentTime + 0.6);
      src.buffer = bgmBuf.buffer;
      src.loop = true;
      src.connect(fade).connect(bgmBus);
      src.start();
      bgm = { name, src };
    } catch { /* 無視 */ }
    return;
  }
  if (bgmLoading === name || Date.now() < bgmRetryAt) return;
  bgmLoading = name;
  (BGM_FILES[name] ? fetchAudio(BGM_FILES[name]) : Promise.resolve(null))
    .then((buffer) => { if (buffer) bgmBuf = { name, buffer }; else bgmMissing.add(name); }, (e) => {
      // 通信の失敗なら次の機会にやり直す。読めない形式のファイルは「なし」とみなす
      if (e?.name === "EncodingError") bgmMissing.add(name);
      else throw e;
    })
    .then(() => { bgmLoading = null; syncBgm(); }, () => { bgmLoading = null; bgmRetryAt = Date.now() + 5000; });
}

// ---------- 内蔵の電子音 ----------
function track(node, stopAt) {
  playing.add(node);
  node.onended = () => playing.delete(node);
  if (stopAt) node.stop(stopAt);
}
function tone(bus, freq, at, len, { type = "triangle", gain = 0.35, to = null } = {}) {
  const t = ctx.currentTime + at;
  const osc = ctx.createOscillator();
  const g = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t);
  if (to) osc.frequency.exponentialRampToValueAtTime(to, t + len);
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(gain, t + 0.008);
  g.gain.exponentialRampToValueAtTime(0.0001, t + len);
  osc.connect(g).connect(bus);
  osc.start(t);
  track(osc, t + len + 0.02);
}
function drum(bus, at, len, gain) {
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
  src.connect(f).connect(g).connect(bus);
  src.start(t);
  track(src);
}
const builtin = {
  tap: (b) => tone(b, 660, 0, 0.09, { gain: 0.2 }),
  count: (b) => tone(b, 523, 0, 0.16),
  stop: (b) => { tone(b, 880, 0, 0.28, { type: "square", gain: 0.18, to: 440 }); drum(b, 0, 0.12, 0.9); },
  saved: (b) => [659, 784, 1047].forEach((f, i) => tone(b, f, i * 0.12, 0.3, { gain: 0.25 })),
  drumroll: (b) => { for (let i = 0; i < 80; i++) drum(b, i * 0.05, 0.07, 0.35 + (i / 80) * 1.1); },
  reveal: (b) => { drum(b, 0, 0.18, 1.1); tone(b, 392, 0, 0.5, { gain: 0.25 }); tone(b, 587, 0.06, 0.5, { gain: 0.25 }); },
  fanfare: (b) => {
    [[523, 0, 0.16], [523, 0.18, 0.16], [523, 0.36, 0.16], [659, 0.54, 0.42], [523, 1.0, 0.2], [659, 1.22, 0.2]]
      .forEach(([f, a, l]) => { tone(b, f, a, l, { type: "sawtooth", gain: 0.16 }); tone(b, f * 1.5, a, l, { gain: 0.14 }); });
    [523, 659, 784, 1047].forEach((f) => tone(b, f, 1.46, 1.6, { type: "sawtooth", gain: 0.11 }));
    drum(b, 1.46, 0.6, 1.2);
  }
};
function emit(name, bus) {
  if (!buffers[name]) return builtin[name](bus);
  const src = ctx.createBufferSource();
  src.buffer = buffers[name];
  src.connect(bus);
  src.start();
  track(src);
}
const SHOW_SOUNDS = ["drumroll", "reveal", "fanfare"];

const within = (p, ms) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error("timeout")), ms))]);

export const sound = {
  // 参加者画面と管理画面で設定を分けて覚える
  init(key) {
    KEY = key;
    try { pref = { ...pref, ...JSON.parse(localStorage.getItem(KEY) || "{}") }; } catch { /* 保存不可の端末 */ }
  },
  get chosen() { return pref.chosen; },
  get on() { return pref.on; },
  get volume() { return pref.volume; },
  get bgm() { return pref.bgm; },
  get bgmVolume() { return pref.bgmVolume; },
  get bgmMissing() { return !!scene && bgmMissing.has(scene); },
  get onlyVenue() { return onlyVenue; },
  get needsTap() { return wanted() && ctx?.state !== "running"; },

  choose(on) { pref.chosen = true; this.set({ on }); },
  set(patch) {
    pref = { ...pref, ...patch };
    save();
    if (wanted()) unlock(); else setSession(false);
    if (!pref.on) this.stopSfx();
    applyVolume();
    syncBgm();
  },

  play(name) {
    if (blocked || !pref.on || ctx?.state !== "running") return;
    if (onlyVenue && SHOW_SOUNDS.includes(name)) return;
    try { emit(name, sfxBus); } catch { /* 音の失敗は無視 */ }
  },

  // 「音をテストする」。必ずタップの処理の中から呼ぶ。
  // true＝端末が再生を始めた（実際に聞こえたかまでは、ページからは分からない）
  async test() {
    setSession(true);
    for (let i = 0; i < 2; i++) {
      try {
        if (!ctx) build();
        if (ctx.state !== "running") await within(ctx.resume(), 1500);
        if (ctx.state !== "running") throw new Error("not running");
        applyVolume();
        emit("saved", testBus);
        return true;
      } catch {
        // 着信などのあと動かなくなることがあるため、一度だけ作り直す
        this.stopAll();
        const old = ctx;
        ctx = null;
        try { old?.close(); } catch { /* 無視 */ }
      }
    }
    return false;
  },

  setScene(name) { scene = name; syncBgm(); },
  setOnlyVenue(on) { if (onlyVenue !== on) { onlyVenue = on; syncBgm(); } },

  stopSfx() {
    for (const n of playing) { try { n.stop(); } catch { /* 停止済み */ } }
    playing.clear();
  },
  stopAll() { this.stopSfx(); stopBgm(); },
  // 計測中の無音：BGMも効果音も止め、解除まで新しい音も出さない
  silence(on) { blocked = on; if (on) this.stopAll(); else syncBgm(); }
};
