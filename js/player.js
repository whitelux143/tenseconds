// 参加者画面
import {
  connect, signInAnonymously, collection, doc, onSnapshot, serverTimestamp
} from "./firebase.js?v=3";
import {
  AppError, clockText, explain, formatCs, formatDiff, h, keepAwake, measureClockOffset,
  msToCs, onReturn, peek, reconnect, resultList, revealAtMs, sleep, toast, transact, withTimeout
} from "./common.js?v=3";
import { groupView, isAll, nextAtMs, overdue, phaseKey, showSounds } from "./show.js?v=3";
import { soundControls, testButton } from "./sound-ui.js?v=3";
import { sound } from "./sound.js?v=3";

const SHOW_UNTIL_MS = 3000;   // この時間を過ぎたら経過時間を隠す
const MIN_STOP_MS = 1000;     // 押し間違い防止：1秒未満のストップは無視
const MAX_MS = 60000;         // 60秒押されなければ中断扱い
const COUNT_STEP_MS = 600;    // 開始前「3・2・1」の間隔
const DRUMROLL_MS = 4000;

sound.init("tenseconds:sound");

const $app = document.getElementById("app");
const $who = document.getElementById("who");
const $net = document.getElementById("netbar");
const $soundBtn = document.getElementById("soundBtn");

const tid = new URLSearchParams(location.search).get("t") || "";
const { auth, db } = connect("player");
const S = {
  uid: null, t: undefined, players: null, claim: undefined, // undefined = まだ不明
  offset: 0, fatal: null, picked: null, confirmMain: false, busy: false, notice: null,
  sentWait: false, results: null, resultsAt: null, revealError: null
};
let game = null;     // 練習・本番の計測中だけ入る
let job = null;      // 送信中の処理 { kind, state, error, tries, timer }
let viewKey = "";
let viewUpdate = null;
let revealTimer = null;
let drumPlayed = false;
let checkedAt = 0;     // 最後にサーバーの内容を受け取った時刻
const mem = {};      // 端末保存が使えないときの控え

const tRef = () => doc(db, "tournaments", tid);
const pRef = (pid) => doc(db, "tournaments", tid, "players", pid);
const cRef = () => doc(db, "tournaments", tid, "claims", S.uid);

// ---------- 端末内の控え（再読み込み・再送用） ----------
const localKey = () => `tenseconds:${tid}:${S.uid}`;
function readLocal() {
  try { return JSON.parse(localStorage.getItem(localKey())) || {}; } catch { return mem[localKey()] || {}; }
}
function writeLocal(patch) {
  const next = { ...readLocal(), ...patch };
  mem[localKey()] = next;
  try { localStorage.setItem(localKey(), JSON.stringify(next)); } catch { /* 保存不可の端末 */ }
}

// ---------- 複数タブ対策 ----------
// 計測中のタブだけが鍵を持つ。タブを閉じると鍵は自動で外れる。
const lockName = () => `tenseconds:${tid}:${S.uid}`;
function acquireLock() {
  if (!navigator.locks) return Promise.resolve(() => {});
  return new Promise((resolve) => {
    navigator.locks.request(lockName(), { ifAvailable: true }, (lock) => {
      if (!lock) { resolve(null); return undefined; }
      return new Promise((release) => resolve(release));
    }).catch(() => resolve(() => {}));
  });
}
let waitingOther = false;
function watchOtherTab() {
  if (waitingOther || !navigator.locks) return;
  waitingOther = true;
  navigator.locks.request(lockName(), () => {}).finally(() => { waitingOther = false; job = null; render(true); });
}

// ---------- 起動 ----------
async function boot() {
  $soundBtn.addEventListener("click", openSoundDialog);
  render();
  if (!/^[A-Za-z0-9]{10,40}$/.test(tid)) {
    S.fatal = { title: "大会のURLから開いてください", body: "このページだけでは大会がわかりません。管理者から届いたURLを、もう一度開いてください。" };
    return render();
  }
  try {
    await auth.authStateReady();
    if (!auth.currentUser) await withTimeout(signInAnonymously(auth));
    S.uid = auth.currentUser.uid;
  } catch (e) {
    S.fatal = { title: "受付の準備ができませんでした", body: explain(e), retry: true };
    return render();
  }
  measureClockOffset(db, S.uid).then((v) => { S.offset = v; render(); });
  listen();
}

function listen() {
  const opt = { includeMetadataChanges: true };
  const fail = (e) => {
    S.fatal = { title: "大会の情報を読み込めませんでした", body: explain(e), retry: true };
    render();
  };
  // 通信できていないときの「データなし」は信用しない（fromCache）
  onSnapshot(tRef(), opt, (s) => {
    $net.hidden = !s.metadata.fromCache || S.t === undefined;
    if (s.metadata.fromCache && (S.t || !s.exists())) return; // 手元の控えで新しい内容を上書きしない
    setTournament(s.exists() ? s.data() : null);
  }, fail);
  onSnapshot(collection(db, "tournaments", tid, "players"), opt, (s) => {
    if (s.metadata.fromCache && (S.players || s.empty)) return;
    checkedAt = Date.now();
    S.players = new Map(s.docs.map((d) => [d.id, { pid: d.id, ...d.data() }]));
    const m = me();
    if (m?.stage === "done") S.sentWait = false;
    render();
  }, fail);
  onSnapshot(cRef(), opt, (s) => {
    if (s.metadata.fromCache && !s.exists()) return;
    const had = !!S.claim;
    S.claim = s.exists() ? s.data() : null;
    if (had && !S.claim) released();
    render();
  }, fail);
}

function setTournament(t) {
  S.t = t;
  checkedAt = Date.now();
  // 発表の取り消し・やり直しがあったら、古い結果を捨てる
  const at = t?.phase === "published" ? revealAtMs(t) : null;
  sound.setOnlyVenue(t?.soundMode === "venue");
  if (at !== S.resultsAt) { S.resultsAt = at; S.results = null; S.revealError = null; drumPlayed = false; }
  showSounds(t, S.offset);
  render();
}

// ---------- 自動の知らせが止まったときの備え ----------
// 待っている間だけ、30秒に1回、大会と自分の状況を直接確かめる。
// 発表中に次の順位が来ないときは早めに確かめ、だめなら間隔を広げる。
let checking = false;
let lateTries = 0;
setInterval(() => {
  if (game || S.busy || job || document.hidden || !S.uid || !S.t || !S.players) return;
  if (S.t.phase === "published" && (!S.t.show || isAll(S.t))) return; // もう変わらない
  const waiting = S.t.phase === "published" || ["done", "interrupted"].includes(me()?.stage);
  const late = overdue(S.t, S.offset);
  if (!late) lateTries = 0;
  const every = late ? Math.min(30000, 2500 * 2 ** lateTries) : 30000;
  if (waiting && Date.now() - checkedAt >= every) { if (late) lateTries++; checkNow(); }
}, 1000);

async function checkNow() {
  if (checking || game) return;
  checking = true;
  checkedAt = Date.now();
  try {
    const pid = S.claim?.pid;
    const [t, p] = await peek(db, [tRef(), ...(pid ? [pRef(pid)] : [])]);
    let changed = false;
    if (!game && phaseKey(t.data()) !== phaseKey(S.t)) { changed = true; setTournament(t.exists() ? t.data() : null); }
    if (!game && p?.exists()) {
      const now = p.data();
      const old = S.players.get(pid);
      if (["stage", "attemptId", "claimUid", "excluded", "retryCount"].some((k) => now[k] !== old?.[k])) {
        changed = true;
        S.players.set(pid, { pid, ...now });
        render();
      }
    }
    if (changed) reconnect(db); // 知らせが止まっていたので、つなぎ直す
  } catch { /* 次の機会に確かめる */ }
  checking = false;
}
const refreshBtn = () => h("button", { type: "button", class: "link-btn", onclick: async (e) => {
  e.target.disabled = true;
  await checkNow();
  await reconnect(db);
  e.target.disabled = false;
} }, "画面が変わらないときは、ここを押す");

function released() {
  if (game) endGame();
  clearJob();
  writeLocal({ attempt: null, practiceCs: null });
  S.picked = null;
  S.confirmMain = false;
  S.notice = "管理者がこの端末の受付を解除しました。参加する場合は、もう一度名前を選んでください。";
}

const me = () => (S.claim && S.players?.get(S.claim.pid)) || null;
const counted = () => [...S.players.values()].filter((p) => !p.excluded);

// ---------- 場面に合うBGM ----------
function bgmScene(m) {
  if (!S.t || !S.players) return null;
  if (S.t.phase === "published") return "result";
  return m && ["done", "interrupted"].includes(m.stage) ? "waiting" : "reception";
}

// ---------- どの画面を出すか ----------
function render(force = false) {
  const m = me();
  $who.textContent = m ? `${m.name}さん` : (S.t?.name || "10秒ぴったりチャレンジ");
  $soundBtn.hidden = !sound.chosen || !!game;
  $soundBtn.textContent = sound.on || sound.bgm ? "音あり" : "音なし";
  if (game) return; // 計測中は画面を差し替えない
  sound.setScene(bgmScene(m));

  const v = decide(m);
  const key = JSON.stringify(v.key);
  if (key === viewKey && !force) { viewUpdate?.(); return; }
  viewKey = key;
  viewUpdate = v.update || null;
  document.body.dataset.tone = v.tone || "";
  $app.replaceChildren(...v.build());
  viewUpdate?.();
  window.scrollTo(0, 0);
}

function decide(m) {
  if (S.fatal) return simple("fatal", S.fatal.title, S.fatal.body, S.fatal.retry && btn("もう一度読み込む", () => location.reload()));
  if (!sound.chosen) return viewSound();
  if (S.t === undefined || !S.players || S.claim === undefined) return { key: "loading", build: () => [h("p", { class: "loading" }, "読み込んでいます…")] };
  if (S.t === null) return simple("none", "大会が見つかりません", "URLが途中で切れているか、大会が削除されています。管理者に確認してください。");
  if (S.t.phase === "published" && !job) return viewReveal(m);
  if (!S.claim) return S.picked && S.players.get(S.picked) ? viewConfirmName(S.players.get(S.picked)) : viewList();
  if (!m || m.claimUid !== S.uid) return { key: "sync", build: () => [h("p", { class: "loading" }, "受付状態を確認しています…")] };

  const local = readLocal();
  const a = local.attempt;
  const mine = a && a.id === m.attemptId;

  // 届け終えていない結果・中断は、画面の状況より優先して必ずサーバーに確認する
  if (S.sentWait) return viewDone(m);
  if (m.stage === "done") {
    if (a) writeLocal({ attempt: null });
    return viewDone(m);
  }
  if (a?.state === "stopped") { startJob("result"); return viewJob(m); }
  if (a?.state === "running" || a?.state === "interrupted") { startJob("interrupt"); return viewJob(m); }
  if (S.busy) return { key: "busy", build: () => [h("p", { class: "loading" }, "準備しています…")] };
  if (m.stage === "playing") {
    if (mine && a.state === "arming") return viewArmed(m);
    startJob("interrupt");
    return viewJob(m);
  }
  if (m.excluded) return simple("excluded", "今回は対象外になっています", "間違いの場合は、管理者に声をかけてください。");
  if (m.stage === "interrupted") return simple("interrupted", "中断しました",
    "本番の途中で画面が離れたため、記録は残っていません。管理者に再挑戦の許可をお願いしています。許可が出ると、この画面が自動で切り替わります。", refreshBtn());
  if (m.stage === "practicing" && local.practiceCs != null) { startJob("practice"); return viewJob(m); }
  if (m.stage === "waiting" || m.stage === "practicing") return viewPractice(m);
  if (m.stage === "practiced") return S.confirmMain ? viewMainConfirm(m) : viewPracticed(m, local.practiceCs);
  return { key: "loading", build: () => [h("p", { class: "loading" }, "読み込んでいます…")] };
}

// ---------- 各画面 ----------
function btn(label, onclick, cls = "btn-main") {
  return h("button", { type: "button", class: `btn ${cls}`, onclick: () => { sound.play("tap"); onclick(); } }, label);
}
function simple(key, title, body, extra) {
  return { key: [key, body], build: () => [h("section", { class: "panel" }, h("h1", {}, title), h("p", {}, body), extra || null)] };
}
function noticeBox() {
  if (!S.notice) return null;
  return h("p", { class: "notice" }, S.notice);
}

function viewSound() {
  const pick = (on) => { sound.choose(on); sound.play("tap"); render(); };
  return {
    key: "sound",
    build: () => [dial(0), h("section", { class: "panel" },
      h("h1", {}, "音を出しますか？"),
      h("p", {}, "あとから右上のボタンで変えられます。計測中の10秒間は、どちらを選んでも無音です。"),
      h("div", { class: "stack" },
        h("button", { type: "button", class: "btn btn-main", onclick: () => pick(true) }, "音あり"),
        h("button", { type: "button", class: "btn btn-sub", onclick: () => pick(false) }, "音なし")),
      h("hr"), testButton())]
  };
}

function viewList() {
  const list = [...S.players.values()].sort((a, b) => a.order - b.order);
  const rows = new Map();
  return {
    key: ["list", S.notice, list.map((p) => [p.pid, p.name])],
    build: () => [h("section", { class: "panel" },
      noticeBox(),
      h("h1", {}, "自分の名前を選んでください"),
      h("ul", { class: "name-list" }, list.map((p) => {
        const note = h("small");
        const b = h("button", { type: "button", onclick: () => { sound.play("tap"); S.picked = p.pid; S.notice = null; render(); } }, h("span", {}, p.name), note);
        rows.set(p.pid, { b, note });
        return h("li", {}, b);
      })))],
    update: () => {
      for (const p of S.players.values()) {
        const r = rows.get(p.pid);
        if (!r) continue;
        r.b.disabled = !!p.claimUid || p.excluded;
        r.note.textContent = p.excluded ? "対象外" : p.claimUid ? "受付済み" : "";
      }
    }
  };
}

function viewConfirmName(p) {
  return {
    key: ["confirm", p.pid, p.name, S.busy, S.notice],
    build: () => [h("section", { class: "panel center" },
      noticeBox(),
      h("h1", { class: "ask-name" }, "あなたの名前は", h("strong", {}, `${p.name}さん`), "ですか？"),
      h("div", { class: "stack" },
        h("button", { type: "button", class: "btn btn-main", disabled: S.busy, onclick: () => { sound.play("tap"); claimName(p.pid); } }, S.busy ? "確認しています…" : "はい、私です"),
        h("button", { type: "button", class: "btn btn-sub", disabled: S.busy, onclick: () => { sound.play("tap"); S.picked = null; S.notice = null; render(); } }, "いいえ、選び直す")))]
  };
}

function viewPractice(m) {
  return {
    key: ["practice", m.name, S.notice],
    build: () => [dial(0), h("section", { class: "panel" },
      noticeBox(),
      h("h1", {}, "まず、練習を1回"),
      h("p", {}, "「3・2・1」のあとに計測が始まります。10秒だと思ったらストップを押してください。時間の表示は3秒で消えます。"),
      btn("練習を始める", startPractice))]
  };
}

function viewPracticed(m, cs) {
  return {
    key: ["practiced", m.name, cs, S.notice],
    build: () => [h("section", { class: "panel center" },
      noticeBox(),
      h("h1", {}, cs != null ? "練習の結果" : "練習は終わっています"),
      cs != null ? h("p", { class: "big-time" }, formatCs(cs), h("small", {}, "秒")) : null,
      cs != null ? h("p", { class: "big-diff" }, formatDiff(cs)) : null,
      h("p", {}, m.retryCount ? "再挑戦の許可が出ました。準備ができたら進んでください。" : "次は本番です。準備ができたら進んでください。"),
      btn("本番へ進む", () => { S.confirmMain = true; S.notice = null; render(); }))]
  };
}

function viewMainConfirm(m) {
  return {
    key: ["mainconfirm", m.name],
    build: () => [h("section", { class: "panel center" },
      h("h1", { class: "ask-name" }, h("strong", {}, `${m.name}さん`), "の本番です。挑戦は1回です。"),
      h("ul", { class: "rules" },
        h("li", {}, "始めると、やり直しはできません。"),
        h("li", {}, "途中で画面を閉じたり、別のアプリに切り替えたりすると中断になります。"),
        h("li", {}, "結果は発表まで表示されません。")),
      h("div", { class: "stack" },
        btn("本番を始める", startMain),
        btn("まだ始めない", () => { S.confirmMain = false; render(); }, "btn-sub")))]
  };
}

function viewArmed(m) {
  return {
    key: ["armed", m.name, S.notice],
    build: () => [h("section", { class: "panel center" },
      noticeBox(),
      h("h1", { class: "ask-name" }, h("strong", {}, `${m.name}さん`), "の本番です。挑戦は1回です。"),
      h("p", {}, "準備ができました。まだ計測は始まっていません。"),
      btn("計測を始める", startMain))]
  };
}

function progressText() {
  const list = counted();
  // 自分の保存は確認済みなので、一覧の更新が届く前でも1人と数える
  const done = list.filter((p) => p.stage === "done" || (S.sentWait && p.pid === S.claim.pid)).length;
  return `完了 ${done}／${list.length}人`;
}
function viewDone(m) {
  const count = h("p", { class: "count" });
  return {
    key: ["done", m.name],
    build: () => [h("section", { class: "panel center" },
      h("h1", { class: "done-title" }, "完了"),
      h("p", {}, "本番の記録を保存しました。結果は全員の発表までお楽しみに。"),
      count,
      h("p", { class: "sub" }, "この画面のまま待つと、発表が自動で始まります。"), refreshBtn())],
    update: () => { count.textContent = progressText(); keepAwake(true); }
  };
}

function viewJob(m) {
  const text = {
    result: ["記録を送っています", "計測は終わっています。同じ記録を送り直すので、測り直しにはなりません。"],
    interrupt: ["中断を伝えています", "本番の途中で画面が離れたため、記録は残っていません。"],
    practice: ["練習の終了を送っています", "練習は終わっています。"]
  };
  const other = job?.state === "other";
  const failed = job?.state === "failed";
  return {
    key: ["job", m.name, job?.kind, job?.state, job?.error?.code],
    build: () => other
      ? [h("section", { class: "panel" }, h("h1", {}, "別のタブで挑戦中です"), h("p", {}, "このタブでは操作できません。計測しているタブに戻ってください。"))]
      : [h("section", { class: "panel" },
        h("h1", {}, failed && job.kind === "result" ? "まだ保存できていません" : text[job.kind][0]),
        h("p", {}, text[job.kind][1]),
        failed ? h("p", { class: "notice" }, `${explain(job.error)} このページを閉じずに、もう一度送ってください。`) : h("p", { class: "loading" }, "送信中…"),
        failed ? btn("もう一度送る", () => runJob()) : null)]
  };
}

// ---------- 名前の確保 ----------
async function claimName(pid) {
  if (S.busy) return;
  S.busy = true;
  S.notice = null;
  render();
  try {
    await transact(db, async (tx) => {
      const claim = await tx.get(cRef());
      if (claim.exists()) {
        if (claim.data().pid === pid) return; // 二重タップ・再送
        throw new AppError("already", "この端末は、すでに別の名前で受付済みです。");
      }
      const p = await tx.get(pRef(pid));
      if (!p.exists() || p.data().excluded) throw new AppError("gone", "この名前は現在選べません。管理者に確認してください。");
      if (p.data().claimUid) throw new AppError("taken", "この名前は、ひと足先に別の端末で受付されました。心当たりがなければ管理者に伝えてください。");
      const now = serverTimestamp();
      tx.set(cRef(), { pid, at: now });
      tx.update(pRef(pid), { claimUid: S.uid, claimedAt: now, stageAt: now });
    });
    sound.play("saved");
  } catch (e) {
    S.notice = explain(e);
    if (e instanceof AppError && e.code !== "timeout") S.picked = null;
  }
  S.busy = false;
  render();
}

// ---------- 練習 ----------
async function startPractice() {
  if (S.busy || game) return;
  S.busy = true;
  S.notice = null;
  render();
  const release = await acquireLock();
  if (!release) { S.busy = false; S.notice = "別のタブで挑戦中です。そちらのタブに戻ってください。"; return render(); }
  const pid = S.claim.pid;
  try {
    await transact(db, async (tx) => {
      const p = (await tx.get(pRef(pid))).data();
      if (p?.claimUid !== S.uid) throw new AppError("revoked", "受付状態が変わりました。ページを読み込み直してください。");
      if (p.stage === "practicing") return;
      if (p.stage !== "waiting") throw new AppError("used", "練習はすでに終わっています。");
      tx.update(pRef(pid), { stage: "practicing", stageAt: serverTimestamp() });
    });
  } catch (e) {
    release();
    S.busy = false;
    S.notice = explain(e);
    return render();
  }
  S.busy = false;
  writeLocal({ practiceCs: null });
  if (document.hidden) { release(); return render(); }
  runGame("practice", release);
}

// ---------- 本番 ----------
const newAttemptId = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");

async function startMain() {
  if (S.busy || game) return;
  S.busy = true;
  S.notice = null;
  render();
  const release = await acquireLock();
  if (!release) { S.busy = false; S.confirmMain = false; S.notice = "別のタブで挑戦中です。そちらのタブに戻ってください。"; return render(); }

  // 挑戦ごとに固有の番号を付ける。通信が途切れても同じ番号でやり直すので、2回分にはならない
  let a = readLocal().attempt;
  if (a?.state !== "arming") a = { id: newAttemptId(), state: "arming" };
  writeLocal({ attempt: a });
  const pid = S.claim.pid;
  try {
    await transact(db, async (tx) => {
      const p = (await tx.get(pRef(pid))).data();
      if (p?.claimUid !== S.uid) throw new AppError("revoked", "受付状態が変わりました。ページを読み込み直してください。");
      if (p.stage === "playing" && p.attemptId === a.id) return;
      if (p.stage !== "practiced") throw new AppError("used", "本番はすでに始まっているか、終わっています。");
      const now = serverTimestamp();
      tx.update(pRef(pid), { stage: "playing", stageAt: now, attemptId: a.id, startedAt: now });
    });
  } catch (e) {
    release();
    S.busy = false;
    S.confirmMain = false;
    if (e.code === "used") writeLocal({ attempt: null });
    S.notice = explain(e);
    return render();
  }
  S.busy = false;
  S.confirmMain = false;
  if (document.hidden) { release(); return render(); } // 計測前なので中断にはしない
  writeLocal({ attempt: { ...a, state: "running" } });
  runGame("main", release);
}

// ---------- 計測（通信は一切しない） ----------
function dial(lit) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 200 200");
  svg.setAttribute("class", "dial");
  svg.setAttribute("aria-hidden", "true");
  for (let i = 0; i < 10; i++) {
    const a0 = ((i * 36 + 4 - 90) * Math.PI) / 180;
    const a1 = (((i + 1) * 36 - 4 - 90) * Math.PI) / 180;
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", `M${100 + 88 * Math.cos(a0)} ${100 + 88 * Math.sin(a0)}A88 88 0 0 1 ${100 + 88 * Math.cos(a1)} ${100 + 88 * Math.sin(a1)}`);
    if (i < lit) path.setAttribute("class", "lit");
    svg.append(path);
  }
  return svg;
}

function runGame(mode, release) {
  const name = me()?.name || "";
  const face = h("p", { class: "face", role: "timer" }, "3");
  const ring = dial(0);
  const segs = [...ring.children];
  const stop = h("button", { type: "button", class: "stop", disabled: true }, "ストップ");
  const hint = h("p", { class: "game-hint" }, "まもなく始まります");
  game = { mode, release, phase: "count", timers: [], raf: 0, t0: 0 };
  const g = game;
  viewKey = "";
  document.body.dataset.tone = "game";
  $who.textContent = `${name}さん`;
  $soundBtn.hidden = true;
  $app.replaceChildren(h("section", { class: "game" },
    h("p", { class: "game-mode" }, mode === "main" ? "本番" : "練習"),
    h("div", { class: "dial-wrap" }, ring, face), hint, stop));
  window.scrollTo(0, 0);
  keepAwake(true);

  sound.play("count");
  [2, 1].forEach((n, i) => g.timers.push(setTimeout(() => { face.textContent = String(n); sound.play("count"); }, COUNT_STEP_MS * (i + 1))));
  g.timers.push(setTimeout(() => {
    sound.silence(true);
    requestAnimationFrame(() => {
      if (game !== g) return;
      stop.disabled = false;
      hint.textContent = "10秒だと思ったらストップ";
      face.textContent = "0.0";
      g.phase = "measure";
      g.t0 = performance.now(); // ここから計測。端末内の、戻ることのない時計を使う
      tick();
    });
  }, COUNT_STEP_MS * 3));

  function tick() {
    if (game !== g || g.phase !== "measure") return;
    const ms = performance.now() - g.t0;
    if (ms >= MAX_MS) return abortGame("timeout");
    if (ms < SHOW_UNTIL_MS) {
      face.textContent = (Math.floor(ms / 100) / 10).toFixed(1);
      segs.forEach((s, i) => s.classList.toggle("lit", ms >= i * 1000));
      g.raf = requestAnimationFrame(tick);
    } else {
      if (!g.hiddenFace) {
        g.hiddenFace = true;
        face.textContent = "？";
        segs.forEach((s) => s.classList.remove("lit"));
      }
      g.timers.push(setTimeout(tick, 500));
    }
  }

  function onStop(e) {
    const now = performance.now(); // 何よりも先に時刻を取る
    e.preventDefault();
    if (game !== g || g.phase !== "measure") return;
    const ms = now - g.t0;
    if (ms < MIN_STOP_MS) return;
    g.phase = "stopped"; // 2回目以降のタップはここで無視される
    const cs = msToCs(ms);
    if (mode === "main") writeLocal({ attempt: { ...readLocal().attempt, state: "stopped", cs } });
    else writeLocal({ practiceCs: cs });
    endGame();
    sound.play("stop");
    startJob(mode === "main" ? "result" : "practice");
    render();
  }
  stop.addEventListener("pointerdown", onStop);
  stop.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") onStop(e); });
  // 読み上げ機能など、pointerdownが出ない操作のため
  stop.addEventListener("click", onStop);
}

function endGame() {
  if (!game) return;
  game.timers.forEach(clearTimeout);
  cancelAnimationFrame(game.raf);
  game.release();
  game = null;
  viewKey = "";
  sound.silence(false);
  keepAwake(false);
}

function abortGame(why) {
  if (!game || game.phase === "stopped") return;
  const main = game.mode === "main";
  if (main) writeLocal({ attempt: { ...readLocal().attempt, state: "interrupted" } });
  else S.notice = why === "timeout" ? "60秒たったため、練習を止めました。もう一度どうぞ。" : "画面が離れたため、練習を止めました。もう一度どうぞ。";
  endGame();
  render();
}
document.addEventListener("visibilitychange", () => {
  if (document.hidden) abortGame("hidden");
  else if (job?.state === "failed") runJob(); // 戻ってきたら未送信分を送る
});
onReturn(async () => {
  if (game || !S.uid) return;
  await reconnect(db);
  checkNow();
  if (S.revealError) { S.revealError = null; render(true); }
});
window.addEventListener("pagehide", () => abortGame("hidden"));

// ---------- 送信（何度送っても同じ結果になる） ----------
function clearJob() { clearTimeout(job?.timer); job = null; }
function startJob(kind) {
  if (job && job.kind === kind) return;
  clearTimeout(job?.timer);
  job = { kind, state: "running", tries: 0 };
  const j = job;
  queueMicrotask(() => { if (job === j) runJob(); });
}
window.addEventListener("online", () => { if (job?.state === "failed") runJob(); });

async function runJob() {
  const j = job;
  if (!j || j.sending) return;
  clearTimeout(j.timer);
  j.sending = true;
  j.state = "running";
  render();
  try {
    if (j.kind === "result") await sendResult();
    else if (j.kind === "practice") await sendPractice();
    else if ((await sendInterrupt()) === "other") {
      j.sending = false;
      j.state = "other";
      render();
      return watchOtherTab();
    }
    if (job === j) job = null;
  } catch (e) {
    j.sending = false;
    if (job !== j) return;
    j.state = "failed";
    j.error = e;
    // 自動の再送は3回だけ。その後はボタン、または通信の復帰で送る
    const wait = [3000, 8000, 20000][j.tries++];
    if (wait) j.timer = setTimeout(runJob, wait);
  }
  render();
}

async function sendPractice() {
  const pid = S.claim.pid;
  await transact(db, async (tx) => {
    const p = (await tx.get(pRef(pid))).data();
    if (p?.claimUid !== S.uid || p.stage !== "practicing") return;
    tx.update(pRef(pid), { stage: "practiced", stageAt: serverTimestamp() });
  });
  // 一覧の更新が届くまで、練習画面に戻らないようにする
  await waitFor(() => me()?.stage !== "practicing");
}

async function sendResult() {
  const a = readLocal().attempt;
  if (a?.state !== "stopped") return;
  const pid = S.claim.pid;
  const outcome = await transact(db, async (tx) => {
    const t = (await tx.get(tRef())).data();
    const p = (await tx.get(pRef(pid))).data();
    if (p?.claimUid !== S.uid || p.attemptId !== a.id) return "invalid";
    if (p.stage === "done") return "ok"; // 前回の送信が実は届いていた
    if (p.stage !== "playing") return "invalid";
    if (t?.phase !== "open") return "closed";
    const now = serverTimestamp();
    tx.set(doc(db, "tournaments", tid, "records", pid), { pid, uid: S.uid, attemptId: a.id, cs: a.cs, createdAt: now });
    tx.update(pRef(pid), { stage: "done", stageAt: now });
    return "ok";
  });
  // ここに来るのは、サーバーから確定の返事を受け取ったときだけ
  writeLocal({ attempt: null });
  if (outcome === "ok") {
    S.sentWait = me()?.stage !== "done"; // 一覧の更新が届くまでのつなぎ
    setTimeout(() => { S.sentWait = false; render(); }, 8000);
    sound.play("saved");
  } else if (outcome === "closed") {
    S.notice = "記録が届く前に結果発表が確定しました。管理者に伝えてください。";
    toast(S.notice, true);
  } else {
    S.notice = "管理者の操作で受付状態が変わったため、前の計測は無効になりました。";
    toast(S.notice, true);
  }
}

async function sendInterrupt() {
  const release = await acquireLock();
  if (!release) return "other";
  const pid = S.claim.pid;
  try {
    // 鍵を取れた＝計測中のタブはもうない。待つ間に別タブが計測を終えていれば、その結果を優先する
    const a = readLocal().attempt;
    if (a?.state === "stopped") return "retry";
    await transact(db, async (tx) => {
      const p = (await tx.get(pRef(pid))).data();
      if (p?.claimUid !== S.uid || p.stage !== "playing") return;
      if (a && p.attemptId !== a.id) return;
      tx.update(pRef(pid), { stage: "interrupted", stageAt: serverTimestamp() });
    });
    writeLocal({ attempt: null });
    await waitFor(() => me()?.stage !== "playing");
    return "ok";
  } finally {
    release();
  }
}

async function waitFor(ok) {
  for (let i = 0; i < 40 && !ok(); i++) await sleep(100);
}

// ---------- 発表 ----------
// 下位から1組ずつ。今どこまで発表したかは管理画面が決め、大会の情報として届く
function viewReveal(m) {
  if (!S.t.show) return viewRevealAtOnce(m);
  keepAwake(true);
  startShowTimer();
  const { step, total, paused, revealed } = S.t.show;
  if (isAll(S.t)) {
    if (S.results) return viewRanking(m);
    if (!S.revealError) fetchResults(0);
    return {
      key: ["final", !!S.revealError], tone: "result",
      build: () => [h("section", { class: "panel center" }, h("h1", {}, "全員の順位"),
        S.revealError ? h("p", { class: "notice" }, explain(S.revealError)) : h("p", { class: "loading" }, "受け取っています…"),
        S.revealError ? btn("もう一度読み込む", () => { S.revealError = null; render(true); }) : null)]
    };
  }
  if (step === 0) {
    const num = h("p", { class: "reveal-num", role: "timer" });
    return {
      key: ["before", paused], tone: "result",
      build: () => [h("section", { class: "panel center" },
        h("h1", {}, paused ? "集計が終わりました" : "まもなく結果発表"),
        paused ? h("p", {}, "発表が始まるまで、このままお待ちください。") : num,
        paused ? null : h("p", {}, `発表予定　${clockText(nextAtMs(S.t) - S.offset)}`),
        h("p", { class: "sub" }, "下位から順に発表します。"), refreshBtn())],
      update: () => {
        const left = Math.ceil((nextAtMs(S.t) - Date.now() - S.offset) / 1000);
        num.textContent = left > 0 ? String(left) : "…";
      }
    };
  }
  const group = revealed[step - 1];
  const past = revealed.slice(0, step - 1).reverse();
  return {
    key: ["group", S.resultsAt, step], tone: "result",
    build: () => [
      h("section", { class: "panel center", "aria-live": "polite" }, groupView(group, S.claim?.pid),
        h("p", { class: "sub" }, step === total ? "このあと、全員の順位を表示します。" : `あと${total - step}組`)),
      past.length ? h("section", { class: "panel" }, h("h2", {}, "ここまでの発表"),
        resultList({ rows: past.flatMap((g) => g.rows), noRecord: [] }, S.claim?.pid)) : null].filter(Boolean)
  };
}

function viewRanking(m) {
  const late = m && !m.excluded && m.stage !== "done";
  return {
    key: ["results", S.resultsAt],
    tone: "result",
    build: () => [h("section", { class: "panel is-final" },
      h("h1", { class: "center" }, S.t.name, h("br"), "全員の順位"),
      resultList(S.results, S.claim?.pid),
      late ? h("p", { class: "notice" }, "あなたの記録は発表の確定までに届かなかったため、順位に入っていません。") : null)]
  };
}

let showTimer = null;
function startShowTimer() {
  showTimer ||= setInterval(() => {
    if (S.t?.phase !== "published" || !S.t.show || isAll(S.t)) { clearInterval(showTimer); showTimer = null; return; }
    showSounds(S.t, S.offset);
    render();
  }, 200);
}

// 以前の方式（全順位を一度に表示）で発表した大会
function viewRevealAtOnce(m) {
  const at = revealAtMs(S.t);
  if (S.results) return viewRanking(m);
  startRevealTimer(at);
  const num = h("p", { class: "reveal-num", role: "timer" });
  const status = h("p", { class: "sub" });
  const again = btn("結果を読み込む", () => { S.revealError = null; fetchResults(at); });
  return {
    key: ["countdown", at],
    tone: "result",
    build: () => [h("section", { class: "panel center" },
      h("h1", {}, "まもなく結果発表"),
      num, h("p", {}, `発表予定　${clockText(at - S.offset)}`), status, again)],
    update: () => {
      const left = Math.max(0, Math.ceil((at - Date.now() - S.offset) / 1000));
      num.textContent = left > 0 ? String(left) : "…";
      status.textContent = S.revealError ? explain(S.revealError) : left > 0 ? "" : "結果を受け取っています";
      again.hidden = !S.revealError;
    }
  };
}

function startRevealTimer(at) {
  if (revealTimer) return;
  keepAwake(true);
  revealTimer = setInterval(() => {
    if (S.t?.phase !== "published" || S.t.show || revealAtMs(S.t) !== at) { stopRevealTimer(); return render(); } // 取り消し
    const left = at - Date.now() - S.offset;
    if (left <= DRUMROLL_MS && left > 0 && !drumPlayed) { drumPlayed = true; sound.play("drumroll"); }
    render();
    if (left <= 0) { stopRevealTimer(); fetchResults(at); }
  }, 200);
}
function stopRevealTimer() { clearInterval(revealTimer); revealTimer = null; }

let fetching = false;
async function fetchResults(at) {
  if (fetching) return;
  fetching = true;
  const run = S.resultsAt;
  const live = Date.now() + S.offset - at < 8000;
  try {
    // 端末とサーバーの時計がわずかにずれていると一度断られることがあるため、10回まで試す
    for (let i = 0; ; i++) {
      try {
        const s = (await peek(db, [doc(db, "tournaments", tid, "results", "final")]))[0];
        if (!s.exists()) throw new AppError("missing", "結果の発表が取り消されたか、準備中です。");
        if (run === S.resultsAt) S.results = s.data(); // 待つ間に取り消されていたら捨てる
        break;
      } catch (e) {
        if (i >= 9 || S.t?.phase !== "published") throw e;
        await sleep(1000);
      }
    }
    if (live) { sound.stopSfx(); sound.play("fanfare"); }
  } catch (e) {
    if (run === S.resultsAt) S.revealError = e;
  }
  fetching = false;
  render();
}

// ---------- 音の設定 ----------
function openSoundDialog() {
  const dlg = h("dialog", { class: "dialog" },
    h("h2", {}, "音の設定"),
    sound.onlyVenue ? h("p", { class: "keep-open" }, "この大会では、BGMと発表の音は会場の端末から流れます。このスマホでは操作の音だけが鳴ります。") : null,
    soundControls(render),
    h("p", { class: "sub" }, "計測中は、設定にかかわらず無音になります。"),
    h("button", { type: "button", class: "btn btn-main", onclick: () => dlg.close() }, "閉じる"));
  dlg.addEventListener("close", () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
}

boot();
