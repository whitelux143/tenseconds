// 参加者画面と管理画面の両方で使う部品
import { disableNetwork, doc, enableNetwork, runTransaction, serverTimestamp, setDoc } from "./firebase.js?v=3";

export const TARGET_CS = 1000; // 10.00秒（1/100秒単位の整数）

// ---------- 計算 ----------
// 記録も順位判定も、必ずこの「1/100秒の整数」だけを使う
export const msToCs = (ms) => Math.round(ms / 10);
export const formatCs = (cs) => `${Math.floor(cs / 100)}.${String(cs % 100).padStart(2, "0")}`;
export function formatDiff(cs) {
  const d = cs - TARGET_CS;
  if (d === 0) return "ぴったり！";
  return `${d > 0 ? "+" : "−"}${formatCs(Math.abs(d))}秒`;
}

// 誤差の小さい順。同じ誤差は同順位（1位・1位・3位…）
export function rankRows(rows) {
  const sorted = rows
    .map((r) => ({ ...r, diff: Math.abs(r.cs - TARGET_CS) }))
    .sort((a, b) => a.diff - b.diff || a.order - b.order);
  let rank = 0;
  let prev = null;
  sorted.forEach((r, i) => {
    if (r.diff !== prev) rank = i + 1;
    r.rank = rank;
    prev = r.diff;
  });
  return sorted;
}

// ---------- 画面部品 ----------
// 文字は必ず文字として入れる（名前にHTMLが混じっても実行されない）
export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k in el && k !== "list") el[k] = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  el.append(...children.flat(Infinity).filter((c) => c != null && c !== false));
  return el;
}

export function toast(message, isError = false) {
  document.querySelector(".toast")?.remove();
  const el = h("div", { class: `toast${isError ? " toast-error" : ""}`, role: "status" }, message);
  // ダイアログの後ろに隠れないよう、開いているダイアログがあればその中に出す
  (document.querySelector("dialog[open]") || document.body).append(el);
  setTimeout(() => el.remove(), 4500);
}

export function askConfirm({ title, body, yes, no = "やめる", danger = false }) {
  return new Promise((resolve) => {
    let answer = false;
    const dlg = h("dialog", { class: "dialog" },
      h("h2", {}, title),
      ...[].concat(body || []).map((t) => h("p", {}, t)),
      h("div", { class: "stack" },
        h("button", { type: "button", class: `btn ${danger ? "btn-danger" : "btn-main"}`, onclick: () => { answer = true; dlg.close(); } }, yes),
        h("button", { type: "button", class: "btn btn-sub", onclick: () => dlg.close() }, no)));
    dlg.addEventListener("close", () => { dlg.remove(); resolve(answer); });
    document.body.append(dlg);
    dlg.showModal();
  });
}

// 画面の自動消灯を防ぐ（対応していない端末では何もしない）
let wakeWanted = false;
let wakeLock = null;
export async function keepAwake(on) {
  wakeWanted = on;
  try {
    if (on && !wakeLock && document.visibilityState === "visible") {
      wakeLock = await navigator.wakeLock.request("screen");
      wakeLock.addEventListener("release", () => { wakeLock = null; });
    } else if (!on && wakeLock) {
      await wakeLock.release();
    }
  } catch { /* 非対応・省電力モードなど */ }
}
document.addEventListener("visibilitychange", () => { if (wakeWanted) keepAwake(true); });

// ---------- 通信 ----------
export class AppError extends Error {
  constructor(code, message) { super(message); this.name = "AppError"; this.code = code; }
}
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function withTimeout(promise, ms = 15000) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new AppError("timeout", "通信に時間がかかっています。")), ms);
    })
  ]).finally(() => clearTimeout(timer));
}

// 読んで→確かめて→書く、をひとまとまりで行う。
// 競り負けたとき、ルールが先に拒否することがあるため、1回だけ読み直して結果を確かめる。
export async function transact(db, fn) {
  const run = () => withTimeout(runTransaction(db, fn));
  try {
    return await run();
  } catch (e) {
    if (!["permission-denied", "aborted", "failed-precondition", "already-exists"].includes(e.code)) throw e;
    await sleep(150 + Math.random() * 350);
    return run();
  }
}

// 画面ロックやアプリ切り替えのあと、受信が止まったままになることがある。
// 接続を張り直し、購読中の内容をサーバーから取り直す。
let reconnecting = null;
export function reconnect(db) {
  reconnecting ||= (async () => {
    try { await withTimeout(disableNetwork(db), 3000); } catch { /* 続ける */ }
    try { await withTimeout(enableNetwork(db), 3000); } catch { /* SDKが自動で再接続する */ }
    reconnecting = null;
  })();
  return reconnecting;
}
// 画面に戻ったとき・通信が戻ったときに1回だけ呼ぶ
export function onReturn(fn) {
  let leftAt = 0;
  let last = 0;
  const run = () => { if (Date.now() - last > 1500) { last = Date.now(); fn(); } };
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) leftAt = Date.now();
    else if (leftAt) { leftAt = 0; run(); }
  });
  window.addEventListener("pageshow", (e) => { if (e.persisted) run(); });
  window.addEventListener("online", run);
}

// 「自動の知らせ」とは別の通信で、今の内容を1回だけ直接読む。
// 知らせが止まっていても使える。何も書き込まずに終える。
export async function peek(db, refs) {
  let snaps = null;
  const stop = new Error("peek");
  try {
    await withTimeout(runTransaction(db, async (tx) => {
      snaps = await Promise.all(refs.map((r) => tx.get(r)));
      throw stop;
    }), 8000);
  } catch (e) {
    if (e !== stop) throw e;
  }
  return snaps;
}

export function explain(e) {
  if (e instanceof AppError) return e.message;
  const table = {
    "unavailable": "通信できません。電波やWi-Fiを確認してください。",
    "permission-denied": "この操作は許可されていません。受付状況が変わったか、ルールの設定が未完了の可能性があります。",
    "resource-exhausted": "本日の無料利用枠の上限に達した可能性があります。",
    "auth/network-request-failed": "通信できません。電波やWi-Fiを確認してください。",
    "auth/invalid-credential": "メールアドレスかパスワードが違います。",
    "auth/invalid-email": "メールアドレスの形が正しくありません。",
    "auth/too-many-requests": "試行回数が多すぎます。しばらく待ってからやり直してください。",
    "auth/operation-not-allowed": "Firebaseでこのログイン方法が有効になっていません。",
    "auth/admin-restricted-operation": "Firebaseで匿名ログインが有効になっていません。",
    "auth/configuration-not-found": "FirebaseのAuthenticationがまだ開始されていません。"
  };
  return table[e?.code] || `うまくいきませんでした（${e?.code || e?.message || "不明なエラー"}）。`;
}

// サーバー時計と端末時計のずれ（ミリ秒）。発表カウントダウンの表示だけに使い、
// ゲームの計測には使わない。
export async function measureClockOffset(db, uid) {
  try {
    const ref = doc(db, "clocks", uid);
    const a = Date.now();
    await withTimeout(setDoc(ref, { at: serverTimestamp() }), 8000);
    const b = Date.now();
    const [snap] = await peek(db, [ref]);
    return snap.data().at.toMillis() - (a + b) / 2;
  } catch {
    return 0;
  }
}

export const revealAtMs = (t) => t.finalizedAt.toMillis() + t.revealDelaySec * 1000;
export const clockText = (ms) => new Date(ms).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit", second: "2-digit" });

export function resultList(data, myPid) {
  return h("div", { class: "results" },
    h("ol", { class: "rank-list" }, data.rows.map((r) =>
      h("li", { class: `rank-row${r.rank === 1 ? " is-first" : ""}${r.pid === myPid ? " is-me" : ""}` },
        h("span", { class: "rank-no" }, h("b", {}, String(r.rank)), "位"),
        h("span", { class: "rank-name" }, r.name, r.pid === myPid ? h("small", {}, "あなた") : null),
        h("span", { class: "rank-time" }, h("b", {}, formatCs(r.cs)), "秒", h("small", {}, formatDiff(r.cs)))))),
    data.noRecord.length
      ? h("p", { class: "no-record" }, `記録なし：${data.noRecord.map((r) => `${r.name}さん`).join("、")}`)
      : null);
}
