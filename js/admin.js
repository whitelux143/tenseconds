// 管理画面
import {
  connect, collection, deleteField, doc, getDocsFromServer, onAuthStateChanged, onSnapshot, orderBy, query,
  serverTimestamp, signInWithEmailAndPassword, signOut, updateDoc, writeBatch
} from "./firebase.js";
import { ADMIN_UID } from "./config.js";
import {
  AppError, askConfirm, clockText, explain, formatCs, formatDiff, h, keepAwake, measureClockOffset,
  rankRows, resultList, revealAtMs, sleep, toast, transact, withTimeout
} from "./common.js";

const MIN = 2;
const MAX = 20;
const PLAYING_LIMIT_MS = 75000;   // 本番中がこれ以上続いたら「わからない」と表示
const PRACTICE_LIMIT_MS = 120000;

const $app = document.getElementById("app");
const $net = document.getElementById("netbar");
const $logout = document.getElementById("logout");
const { auth, db } = connect("admin");

let offset = 0;
let unsubs = [];
let D = null;      // 開いている大会の状態
let clockTimer = null;

const tRef = (tid) => doc(db, "tournaments", tid);
const sub = (tid, name) => collection(db, "tournaments", tid, name);
const subDoc = (tid, name, id) => doc(db, "tournaments", tid, name, id);

$logout.addEventListener("click", () => signOut(auth));
window.addEventListener("hashchange", route);

let loginError = "";
onAuthStateChanged(auth, async (user) => {
  if (user && user.uid !== ADMIN_UID) {
    loginError = "このアカウントは管理者として登録されていません。";
    await signOut(auth);
    return;
  }
  $logout.hidden = !user;
  if (user) measureClockOffset(db, user.uid).then((v) => { offset = v; paint(); });
  route();
});

function cleanup() {
  unsubs.forEach((u) => u());
  unsubs = [];
  clearInterval(clockTimer);
  clearTimeout(D?.retryTimer);
  D = null;
  $net.hidden = true;
  keepAwake(false);
}
function route() {
  cleanup();
  if (!auth.currentUser) return showLogin();
  const tid = new URLSearchParams(location.hash.slice(1)).get("t");
  if (tid && /^[A-Za-z0-9]{10,40}$/.test(tid)) showTournament(tid);
  else showList();
}
const go = (tid) => { location.hash = tid ? `t=${tid}` : ""; };

// ---------- ログイン ----------
function showLogin() {
  const mail = h("input", { type: "email", id: "mail", autocomplete: "username", required: true });
  const pass = h("input", { type: "password", id: "pass", autocomplete: "current-password", required: true });
  const msg = h("p", { class: "notice", role: "alert", hidden: !loginError }, loginError);
  const submit = h("button", { type: "submit", class: "btn btn-main" }, "ログイン");
  loginError = "";
  const form = h("form", {
    class: "panel",
    onsubmit: async (e) => {
      e.preventDefault();
      submit.disabled = true;
      msg.hidden = true;
      try {
        await withTimeout(signInWithEmailAndPassword(auth, mail.value.trim(), pass.value));
      } catch (err) {
        msg.textContent = explain(err);
        msg.hidden = false;
        submit.disabled = false;
      }
    }
  }, h("h1", {}, "管理者ログイン"), msg,
  h("label", { class: "field", for: "mail" }, "メールアドレス", mail),
  h("label", { class: "field", for: "pass" }, "パスワード", pass), submit);
  $app.replaceChildren(form);
}

// ---------- 大会の一覧と作成 ----------
function showList() {
  const list = h("ul", { class: "t-list" }, h("li", { class: "loading" }, "読み込んでいます…"));
  $app.replaceChildren(
    h("section", { class: "panel" },
      h("h1", {}, "大会"),
      h("button", { type: "button", class: "btn btn-main", onclick: showCreate }, "新しい大会を作る"),
      list));
  unsubs.push(onSnapshot(query(collection(db, "tournaments"), orderBy("createdAt", "desc")), (s) => {
    list.replaceChildren(...(s.empty
      ? [h("li", { class: "sub" }, "まだ大会がありません。")]
      : s.docs.map((d) => {
        const t = d.data();
        const day = t.createdAt?.toDate?.().toLocaleDateString("ja-JP") || "";
        return h("li", {}, h("button", { type: "button", onclick: () => go(d.id) },
          h("span", {}, t.name, h("small", {}, `${day}　${t.playerIds.length}人`)),
          h("em", { class: `chip ${t.phase === "published" ? "c-done" : "c-ready"}` }, t.phase === "published" ? "発表済み" : "受付中")));
      })));
  }, (e) => list.replaceChildren(h("li", { class: "notice" }, explain(e)))));
}

function cleanNames(text) {
  const names = text.split(/\r?\n/).map((n) => n.replace(/\s+/g, " ").trim()).filter(Boolean);
  const dup = names.find((n, i) => names.indexOf(n) !== i);
  if (dup) throw new AppError("dup", `「${dup}」が2回入っています。区別できる名前にしてください。`);
  const long = names.find((n) => n.length > 20);
  if (long) throw new AppError("long", `「${long}」が長すぎます。20文字以内にしてください。`);
  return names;
}
const newPlayer = (name, order) => ({
  name, order, excluded: false, stage: "waiting", stageAt: serverTimestamp(),
  claimUid: null, claimedAt: null, attemptId: null, startedAt: null, retryCount: 0
});

function showCreate() {
  cleanup();
  const title = h("input", { type: "text", id: "title", maxLength: 40, required: true, placeholder: "例：新年会 10秒チャレンジ" });
  const names = h("textarea", { id: "names", rows: 10, required: true, placeholder: "1行に1人ずつ" });
  const count = h("p", { class: "sub" });
  const msg = h("p", { class: "notice", role: "alert", hidden: true });
  const submit = h("button", { type: "submit", class: "btn btn-main" }, "この内容で作る");
  const sync = () => { count.textContent = `${names.value.split(/\n/).filter((n) => n.trim()).length}人（${MIN}〜${MAX}人）`; };
  names.addEventListener("input", sync);
  sync();
  $app.replaceChildren(h("form", {
    class: "panel",
    onsubmit: async (e) => {
      e.preventDefault();
      msg.hidden = true;
      try {
        const list = cleanNames(names.value);
        if (!title.value.trim()) throw new AppError("title", "大会名を入れてください。");
        if (list.length < MIN || list.length > MAX) throw new AppError("count", `参加者は${MIN}〜${MAX}人で登録してください（今は${list.length}人）。`);
        submit.disabled = true;
        const ref = doc(collection(db, "tournaments"));
        const batch = writeBatch(db);
        const ids = list.map((name, i) => {
          const p = doc(sub(ref.id, "players"));
          batch.set(p, newPlayer(name, i));
          return p.id;
        });
        batch.set(ref, {
          name: title.value.trim(), createdAt: serverTimestamp(), phase: "open",
          playerIds: ids, nextOrder: list.length, autoPublish: true, revealDelaySec: 15
        });
        await withTimeout(batch.commit());
        go(ref.id);
      } catch (err) {
        msg.textContent = err.code === "timeout"
          ? "保存を確認できませんでした。二重に作らないよう、一覧に戻って大会ができていないか確認してください。" : explain(err);
        msg.hidden = false;
        submit.disabled = false;
      }
    }
  }, h("h1", {}, "新しい大会"),
  h("label", { class: "field", for: "title" }, "大会名", title),
  h("label", { class: "field", for: "names" }, "参加者の名前（管理者は含めません）", names), count,
  h("p", { class: "sub" }, "大会のURLを知っている人は、この名前を見られます。"),
  msg,
  h("div", { class: "stack" }, submit, h("button", { type: "button", class: "btn btn-sub", onclick: route }, "一覧に戻る"))));
}

// ---------- 大会の画面 ----------
function showTournament(tid) {
  D = { tid, t: null, players: null, records: new Map(), result: null, live: false, showTimes: false, finalizing: false, autoError: null, tries: 0, ui: null, sheet: null };
  const d = D;
  $app.replaceChildren(h("p", { class: "loading" }, "読み込んでいます…"));
  const opt = { includeMetadataChanges: true };
  const fail = (e) => { $app.replaceChildren(h("section", { class: "panel" }, h("h1", {}, "読み込めませんでした"), h("p", { class: "notice" }, explain(e)), backButton())); };

  unsubs.push(onSnapshot(tRef(tid), opt, (s) => {
    if (D !== d) return;
    if (!s.exists()) {
      if (!s.metadata.fromCache) $app.replaceChildren(h("section", { class: "panel" }, h("h1", {}, "大会が見つかりません"), backButton()));
      return;
    }
    d.t = s.data();
    d.tLive = !s.metadata.fromCache;
    if (d.t.phase === "open") d.result = null;
    onData();
  }, fail));
  unsubs.push(onSnapshot(query(sub(tid, "players"), orderBy("order")), opt, (s) => {
    if (D !== d || (s.empty && s.metadata.fromCache)) return;
    d.players = s.docs.map((x) => ({ pid: x.id, ...x.data() }));
    d.pLive = !s.metadata.fromCache;
    onData();
  }, fail));
  unsubs.push(onSnapshot(sub(tid, "records"), opt, (s) => {
    if (D !== d) return;
    d.records = new Map(s.docs.map((x) => [x.id, x.data()]));
    paint();
  }, fail));
  unsubs.push(onSnapshot(subDoc(tid, "results", "final"), (s) => {
    if (D !== d) return;
    d.result = s.exists() ? s.data() : null;
    paint();
  }, fail));

  clockTimer = setInterval(paint, 1000); // 画面表示だけの更新。通信はしない
  keepAwake(true);
}

const backButton = () => h("button", { type: "button", class: "btn btn-sub", onclick: () => go(null) }, "大会の一覧に戻る");

function onData() {
  const d = D;
  d.live = !!d.tLive && !!d.pLive;
  $net.hidden = d.live || !d.t || !d.players;
  if (!d.t || !d.players) return;
  paint();
  autoCheck();
}

const active = (d) => d.players.filter((p) => !p.excluded);
const allDone = (d) => {
  const list = active(d);
  return list.length > 0 && list.every((p) => p.stage === "done") && d.players.length === d.t.playerIds.length;
};

// ---------- 状況の表示 ----------
function statusOf(p) {
  const age = p.stageAt ? Date.now() + offset - p.stageAt.toMillis() : 0;
  const off = p.claimUid ? "" : "（受付は解除中）";
  if (p.excluded) return ["対象外（欠席など）", "c-off"];
  switch (p.stage) {
    case "waiting": return p.claimUid ? ["受付済み", "c-ready"] : ["未開始", "c-none"];
    case "practicing": return age > PRACTICE_LIMIT_MS ? ["練習中のまま応答なし。画面を離れた可能性", "c-unknown"] : ["練習中", "c-play"];
    case "practiced": return [`${p.retryCount ? "再挑戦できます" : "練習終了"}${off}`, "c-ready"];
    case "playing": return age > PLAYING_LIMIT_MS ? ["送信待ち、または中断の可能性（ここからは確認できません）", "c-unknown"] : ["本番中", "c-play"];
    case "interrupted": return [`中断。再挑戦の許可待ち${off}`, "c-alert"];
    case "done": return [`本番完了${off}`, "c-done"];
    default: return ["不明", "c-unknown"];
  }
}

function buildTournament(d) {
  const ui = {};
  ui.name = h("h1");
  ui.doneNum = h("b");
  ui.doneText = h("p", { class: "done-count" }, "完了", ui.doneNum);
  ui.breakdown = h("p", { class: "sub" });
  ui.bar = h("div", { class: "bar", "aria-hidden": "true" });
  ui.pub = h("section", { class: "panel" });
  ui.list = h("ul", { class: "p-list" });
  ui.timesBtn = h("button", { type: "button", class: "link-btn", onclick: () => { d.showTimes = !d.showTimes; paint(); } });
  ui.addBtn = h("button", { type: "button", class: "btn btn-sub", onclick: addPlayers }, "参加者を追加する");
  const url = shareUrl(d.tid);
  ui.root = [
    h("section", { class: "panel" },
      h("button", { type: "button", class: "link-btn", onclick: () => go(null) }, "← 大会の一覧"),
      ui.name,
      h("button", { type: "button", class: "link-btn", onclick: renameTournament }, "大会名を変える"),
      ui.doneText, ui.bar, ui.breakdown),
    ui.pub,
    h("section", { class: "panel" },
      h("h2", {}, "参加者に送るURL"),
      h("p", { class: "url" }, url),
      h("div", { class: "row" },
        h("button", { type: "button", class: "btn btn-main", onclick: () => copy(url) }, "コピー"),
        navigator.share ? h("button", { type: "button", class: "btn btn-sub", onclick: () => navigator.share({ title: d.t.name, url }).catch(() => {}) }, "共有") : null)),
    h("section", { class: "panel" },
      h("div", { class: "head" }, h("h2", {}, "参加者"), ui.timesBtn),
      h("p", { class: "sub" }, "名前を押すと、受付解除・再挑戦・欠席の操作ができます。"),
      ui.list, ui.addBtn),
    h("section", { class: "panel" },
      h("h2", {}, "大会の削除"),
      h("p", { class: "sub" }, "参加者名と記録をすべて消します。元に戻せません。"),
      h("button", { type: "button", class: "btn btn-danger-sub", onclick: deleteTournament }, "この大会を削除する"))
  ];
  return ui;
}

function paint() {
  const d = D;
  if (!d?.t || !d.players) return;
  if (!d.ui) { d.ui = buildTournament(d); $app.replaceChildren(...d.ui.root); }
  const { ui, t } = d;
  const list = active(d);
  const done = list.filter((p) => p.stage === "done").length;
  ui.name.textContent = t.name;
  ui.doneNum.textContent = `${done}／${list.length}人`;
  ui.bar.replaceChildren(...list.map((p) => h("i", { class: statusOf(p)[1] })));

  const count = (f) => d.players.filter(f).length;
  const parts = [
    ["未開始", count((p) => !p.excluded && p.stage === "waiting" && !p.claimUid)],
    ["受付済み", count((p) => !p.excluded && p.stage === "waiting" && p.claimUid)],
    ["練習中", count((p) => !p.excluded && p.stage === "practicing")],
    ["練習終了", count((p) => !p.excluded && p.stage === "practiced")],
    ["本番中・確認できない", count((p) => !p.excluded && p.stage === "playing")],
    ["中断", count((p) => !p.excluded && p.stage === "interrupted")],
    ["対象外", count((p) => p.excluded)]
  ].filter(([, n]) => n);
  ui.breakdown.textContent = parts.map(([k, n]) => `${k} ${n}人`).join("　");

  ui.timesBtn.textContent = d.showTimes ? "記録を隠す" : "記録を表示";
  ui.addBtn.hidden = t.phase !== "open" || d.players.length >= MAX;
  const listKey = JSON.stringify([d.showTimes, d.players.map((p) => [p.pid, p.name, statusOf(p), d.records.get(p.pid)?.cs])]);
  if (listKey !== d.listKey) {
    d.listKey = listKey;
    ui.list.replaceChildren(...d.players.map((p) => {
      const [label, cls] = statusOf(p);
      const rec = d.records.get(p.pid);
      return h("li", {}, h("button", { type: "button", onclick: () => openSheet(p.pid) },
        h("span", {}, p.name, d.showTimes && rec ? h("small", {}, `${formatCs(rec.cs)}秒（${formatDiff(rec.cs)}）`) : null),
        h("em", { class: `chip ${cls}` }, label)));
    }));
  }
  paintPublish(d, list.length, done);
  d.sheet?.();
}

function paintPublish(d, total, done) {
  const { t, ui } = d;
  const left = t.phase === "published" ? Math.ceil((revealAtMs(t) - Date.now() - offset) / 1000) : null;
  const key = JSON.stringify([t.phase, t.autoPublish, t.revealDelaySec, total === done, d.live, d.finalizing, d.autoError?.message, !!d.result, left > 0, t.finalizedAt?.toMillis?.()]);
  if (key !== d.pubKey) {
    d.pubKey = key;
    if (t.phase === "published") {
      ui.left = h("p", { class: "reveal-num" });
      ui.pub.replaceChildren(
        h("h2", {}, left > 0 ? "結果発表まで" : "結果発表"),
        left > 0 ? ui.left : (d.result ? resultList(d.result, null) : h("p", { class: "loading" }, "読み込んでいます…")),
        h("p", { class: "sub" }, `発表予定　${clockText(revealAtMs(t) - offset)}。発表は確定済みなので、この画面を閉じても参加者には表示されます。`),
        h("button", { type: "button", class: "btn btn-sub", onclick: reopen }, "発表を取り消して受付に戻す"));
    } else {
      const sw = h("input", { type: "checkbox", id: "auto", checked: t.autoPublish, onchange: () => setting({ autoPublish: sw.checked }) });
      const sel = h("select", { id: "delay", onchange: () => setting({ revealDelaySec: Number(sel.value) }) },
        [10, 15, 30, 60].map((n) => h("option", { value: String(n), selected: n === t.revealDelaySec }, `${n}秒後`)));
      ui.pub.replaceChildren(
        h("h2", {}, "結果発表"),
        h("label", { class: "switch", for: "auto" }, sw, "全員の本番が終わったら自動で発表する"),
        h("p", { class: t.autoPublish ? "keep-open" : "sub" }, t.autoPublish
          ? "自動発表は、この画面を開いている間だけ働きます。画面を閉じる、別のアプリに切り替える、スマホをロックすると保留になります。開き直すと続きから処理します。"
          : "自動発表は切ってあります。下のボタンで発表してください。"),
        h("label", { class: "field", for: "delay" }, "集計が終わってから発表まで", sel),
        d.finalizing ? h("p", { class: "loading" }, "集計しています…") : null,
        d.autoError ? h("p", { class: "notice" }, `発表を確定できませんでした。${explain(d.autoError)}`) : null,
        h("button", { type: "button", class: "btn btn-main", disabled: d.finalizing || done === 0, onclick: manualPublish }, "手動で結果を発表する"),
        done === 0 ? h("p", { class: "sub" }, "1人以上の本番が終わると押せます。") : null);
    }
  }
  if (left > 0) ui.left.textContent = String(left);
}

async function setting(patch) {
  const d = D;
  try { await withTimeout(updateDoc(tRef(d.tid), patch)); } catch (e) { toast(explain(e), true); d.pubKey = null; paint(); }
}

// ---------- 集計と発表 ----------
// 同時に2回動いても、最初の1回だけが発表を確定する（phaseを読んでから書くため）
async function finalize(tid, auto) {
  return transact(db, async (tx) => {
    const ts = await tx.get(tRef(tid));
    const t = ts.data();
    if (!t || t.phase !== "open") return "already";
    if (auto && !t.autoPublish) return "off";
    const players = (await Promise.all(t.playerIds.map((id) => tx.get(subDoc(tid, "players", id)))))
      .filter((s) => s.exists()).map((s) => ({ pid: s.id, ...s.data() })).filter((p) => !p.excluded);
    const finished = players.filter((p) => p.stage === "done");
    if (!finished.length) throw new AppError("empty", "本番の記録がまだありません。");
    if (auto && finished.length !== players.length) return "notyet";
    const recs = await Promise.all(finished.map((p) => tx.get(subDoc(tid, "records", p.pid))));
    const rows = finished.map((p, i) => {
      if (!recs[i].exists()) throw new AppError("missing", `${p.name}さんの記録が見つかりません。再挑戦を許可してください。`);
      return { pid: p.pid, name: p.name, order: p.order, cs: recs[i].data().cs };
    });
    tx.set(subDoc(tid, "results", "final"), {
      rows: rankRows(rows).map(({ pid, name, cs, diff, rank }) => ({ pid, name, cs, diff, rank })),
      noRecord: players.filter((p) => p.stage !== "done").map((p) => ({ pid: p.pid, name: p.name }))
    });
    tx.update(tRef(tid), { phase: "published", finalizedAt: serverTimestamp() });
    return "ok";
  });
}

async function publish(auto) {
  const d = D;
  if (d.finalizing) return;
  d.finalizing = true;
  d.autoError = null;
  paint();
  try {
    await finalize(d.tid, auto);
    d.tries = 0;
  } catch (e) {
    d.autoError = e;
    const wait = [3000, 8000, 20000, 60000][Math.min(d.tries++, 3)];
    if (auto) d.retryTimer = setTimeout(() => { if (D === d) autoCheck(); }, wait);
  }
  d.finalizing = false;
  if (D === d) paint();
}

function autoCheck() {
  const d = D;
  if (!d?.live || !d.t.autoPublish || d.t.phase !== "open" || d.finalizing || !allDone(d)) return;
  clearTimeout(d.retryTimer);
  publish(true);
}

async function manualPublish() {
  const d = D;
  const missing = active(d).filter((p) => p.stage !== "done");
  const ok = await askConfirm({
    title: "結果を発表しますか？",
    body: missing.length
      ? [`まだ終わっていない人が${missing.length}人います：${missing.map((p) => `${p.name}さん`).join("、")}`, "この人たちは「記録なし」として発表され、以後は記録を送れません。"]
      : ["全員の記録がそろっています。"],
    yes: "発表する"
  });
  if (ok && D === d) publish(false);
}

async function reopen() {
  const d = D;
  const ok = await askConfirm({
    title: "発表を取り消しますか？",
    body: ["受付に戻り、再挑戦などの操作ができるようになります。すでに結果を見た人の画面からも消えます。", "すぐに再発表されないよう、自動発表は切った状態になります。"],
    yes: "取り消す", danger: true
  });
  if (!ok) return;
  await act(() => transact(db, async (tx) => {
    const t = (await tx.get(tRef(d.tid))).data();
    if (t.phase !== "published") return;
    tx.delete(subDoc(d.tid, "results", "final"));
    tx.update(tRef(d.tid), { phase: "open", autoPublish: false, finalizedAt: deleteField() });
  }), "受付に戻しました。");
}

// ---------- 参加者ごとの操作 ----------
async function act(fn, doneText) {
  try { await fn(); if (doneText) toast(doneText); return true; } catch (e) { toast(explain(e), true); return false; }
}

// 発表前であることと最新の状態を確かめてから、1人分を書き換える
function editPlayer(pid, fn) {
  const { tid } = D;
  return transact(db, async (tx) => {
    const t = (await tx.get(tRef(tid))).data();
    if (t?.phase !== "open") throw new AppError("closed", "発表が確定しているため変更できません。先に発表を取り消してください。");
    const ref = subDoc(tid, "players", pid);
    const s = await tx.get(ref);
    if (!s.exists()) throw new AppError("gone", "この参加者は見つかりません。");
    return fn(tx, ref, s.data(), t, tid);
  });
}

function openSheet(pid) {
  const d = D;
  const body = h("div");
  const dlg = h("dialog", { class: "dialog sheet" }, body, h("button", { type: "button", class: "btn btn-sub", onclick: () => dlg.close() }, "閉じる"));
  let shown = "";
  d.sheet = () => {
    const p = d.players.find((x) => x.pid === pid);
    if (!p) return dlg.close();
    const rec = d.records.get(pid);
    const open = d.t.phase === "open";
    const key = JSON.stringify([p.name, statusOf(p), p.claimUid, p.stage, rec?.cs, d.showTimes, open]);
    if (key === shown) return;
    shown = key;
    const b = (label, fn, cls = "btn-sub") => h("button", { type: "button", class: `btn ${cls}`, onclick: () => fn(p) }, label);
    const canRetry = ["interrupted", "playing", "done"].includes(p.stage) && !p.excluded;
    body.replaceChildren(...[
      h("h2", {}, `${p.name}さん`),
      h("p", {}, h("em", { class: `chip ${statusOf(p)[1]}` }, statusOf(p)[0])),
      h("p", { class: "sub" }, `最後の更新 ${p.stageAt ? clockText(p.stageAt.toMillis()) : "—"}　再挑戦の許可 ${p.retryCount}回`),
      rec ? h("p", {}, d.showTimes ? `記録 ${formatCs(rec.cs)}秒（${formatDiff(rec.cs)}）` : "記録は保存済みです（「記録を表示」で見られます）") : null,
      !open ? h("p", { class: "notice" }, "発表が確定しているため、変更できません。") : null,
      open ? h("div", { class: "stack" },
        canRetry ? b("再挑戦を許可する", grantRetry, p.stage === "interrupted" ? "btn-main" : "btn-sub") : null,
        p.claimUid ? b("受付を解除する（端末の変更）", releaseClaim) : null,
        b(p.excluded ? "参加者に戻す" : "欠席・対象外にする", toggleExclude),
        b("名前を直す", renamePlayer),
        p.stage === "waiting" && !p.claimUid && d.players.length > MIN ? b("名簿から削除する", removePlayer, "btn-danger-sub") : null) : null
    ].filter(Boolean));
  };
  dlg.addEventListener("close", () => { d.sheet = null; dlg.remove(); });
  document.body.append(dlg);
  d.sheet();
  dlg.showModal();
}

async function grantRetry(p) {
  const warn = {
    done: ["保存済みの記録は無効になります（管理者用の控えには残ります）。"],
    playing: ["今まさに計測中か、送信待ちの可能性があります。許可すると、あとから届いた前回の記録は受け付けません。", "本人の画面を確認してから許可してください。"],
    interrupted: ["もう一度、本番に1回だけ挑戦できるようになります。"]
  }[p.stage];
  if (!warn || !(await askConfirm({ title: `${p.name}さんの再挑戦を許可しますか？`, body: warn, yes: "許可する" }))) return;
  act(() => editPlayer(p.pid, async (tx, ref, now, t, tid) => {
    if (now.stage !== p.stage || now.attemptId !== p.attemptId) throw new AppError("changed", "確認中に状況が変わりました。もう一度確かめてください。");
    const rRef = subDoc(tid, "records", p.pid);
    const rec = await tx.get(rRef);
    if (rec.exists()) {
      tx.set(doc(sub(tid, "voided")), { ...rec.data(), name: now.name, voidedAt: serverTimestamp() });
      tx.delete(rRef);
    }
    tx.update(ref, { stage: "practiced", stageAt: serverTimestamp(), attemptId: null, startedAt: null, retryCount: now.retryCount + 1 });
  }), "再挑戦を許可しました。");
}

async function releaseClaim(p) {
  if (!(await askConfirm({
    title: `${p.name}さんの受付を解除しますか？`,
    body: ["今の端末では操作できなくなり、別の端末で同じ名前を選べるようになります。", "練習や本番の進み具合は引き継がれます。本番中・送信待ちの場合は「中断」になり、まだ届いていない記録は無効になります。"],
    yes: "解除する"
  }))) return;
  act(() => editPlayer(p.pid, async (tx, ref, now, t, tid) => {
    if (!now.claimUid) return;
    tx.delete(subDoc(tid, "claims", now.claimUid));
    const stage = { practicing: "waiting", playing: "interrupted" }[now.stage] || now.stage;
    tx.update(ref, { claimUid: null, claimedAt: null, stage, stageAt: serverTimestamp() });
  }), "受付を解除しました。");
}

async function toggleExclude(p) {
  const off = !p.excluded;
  if (off && !(await askConfirm({
    title: `${p.name}さんを対象外にしますか？`,
    body: ["順位と人数から外れます。あとで戻せます。", D.t.autoPublish ? "残り全員の本番が終わっている場合、すぐに自動発表が始まります。" : ""].filter(Boolean),
    yes: "対象外にする"
  }))) return;
  act(() => editPlayer(p.pid, async (tx, ref) => { tx.update(ref, { excluded: off }); }), off ? "対象外にしました。" : "参加者に戻しました。");
}

function askText({ title, label, value = "", yes, multi = false }) {
  return new Promise((resolve) => {
    let out = null;
    const input = multi ? h("textarea", { id: "ask", rows: 6 }) : h("input", { type: "text", id: "ask", maxLength: 40 });
    input.value = value;
    const dlg = h("dialog", { class: "dialog" }, h("form", { onsubmit: (e) => { e.preventDefault(); out = input.value; dlg.close(); } },
      h("h2", {}, title), h("label", { class: "field", for: "ask" }, label, input),
      h("div", { class: "stack" }, h("button", { type: "submit", class: "btn btn-main" }, yes),
        h("button", { type: "button", class: "btn btn-sub", onclick: () => dlg.close() }, "やめる"))));
    dlg.addEventListener("close", () => { dlg.remove(); resolve(out); });
    document.body.append(dlg);
    dlg.showModal();
  });
}

async function renamePlayer(p) {
  const d = D;
  const text = await askText({ title: "名前を直す", label: "名前", value: p.name, yes: "保存する" });
  if (text == null) return;
  act(async () => {
    const [name] = cleanNames(text);
    if (!name) throw new AppError("empty", "名前を入れてください。");
    if (d.players.some((x) => x.pid !== p.pid && x.name === name)) throw new AppError("dup", `「${name}」はすでにいます。区別できる名前にしてください。`);
    await editPlayer(p.pid, async (tx, ref) => { tx.update(ref, { name }); });
  }, "名前を直しました。");
}

async function removePlayer(p) {
  if (!(await askConfirm({ title: `${p.name}さんを名簿から削除しますか？`, body: "まだ始めていない人だけ削除できます。", yes: "削除する", danger: true }))) return;
  act(() => editPlayer(p.pid, async (tx, ref, now, t, tid) => {
    if (now.claimUid || now.stage !== "waiting") throw new AppError("started", "すでに受付が始まっています。「対象外」をお使いください。");
    if (t.playerIds.length <= MIN) throw new AppError("min", `参加者は${MIN}人以上必要です。`);
    tx.delete(ref);
    tx.update(tRef(tid), { playerIds: t.playerIds.filter((id) => id !== p.pid) });
  }), "削除しました。");
}

async function addPlayers() {
  const d = D;
  const text = await askText({ title: "参加者を追加する", label: `1行に1人ずつ（あと${MAX - d.players.length}人まで）`, yes: "追加する", multi: true });
  if (text == null) return;
  act(async () => {
    const names = cleanNames(text);
    if (!names.length) throw new AppError("empty", "名前を入れてください。");
    const dup = names.find((n) => d.players.some((p) => p.name === n));
    if (dup) throw new AppError("dup", `「${dup}」はすでにいます。`);
    const refs = names.map(() => doc(sub(d.tid, "players")));
    await transact(db, async (tx) => {
      const t = (await tx.get(tRef(d.tid))).data();
      if (t.phase !== "open") throw new AppError("closed", "発表が確定しているため追加できません。");
      if (t.playerIds.includes(refs[0].id)) return;
      if (t.playerIds.length + names.length > MAX) throw new AppError("max", `参加者は${MAX}人までです。`);
      refs.forEach((r, i) => tx.set(r, newPlayer(names[i], t.nextOrder + i)));
      tx.update(tRef(d.tid), { playerIds: [...t.playerIds, ...refs.map((r) => r.id)], nextOrder: t.nextOrder + names.length });
    });
  }, "追加しました。");
}

async function renameTournament() {
  const d = D;
  const text = await askText({ title: "大会名を変える", label: "大会名", value: d.t.name, yes: "保存する" });
  if (text == null) return;
  if (!text.trim()) return toast("大会名を入れてください。", true);
  act(() => withTimeout(updateDoc(tRef(d.tid), { name: text.trim() })), "大会名を変えました。");
}

async function deleteTournament() {
  const d = D;
  if (!(await askConfirm({ title: "この大会を削除しますか？", body: [`「${d.t.name}」の参加者名と記録をすべて消します。元に戻せません。`], yes: "完全に削除する", danger: true }))) return;
  await act(async () => {
    const refs = [];
    for (const name of ["players", "claims", "records", "voided", "results"]) {
      const s = await withTimeout(getDocsFromServer(sub(d.tid, name)));
      s.forEach((x) => refs.push(x.ref));
    }
    refs.push(tRef(d.tid)); // 大会本体は最後
    for (let i = 0; i < refs.length; i += 400) {
      const batch = writeBatch(db);
      refs.slice(i, i + 400).forEach((r) => batch.delete(r));
      await withTimeout(batch.commit());
    }
    go(null);
  }, "大会を削除しました。");
}

// ---------- 共有URL ----------
function shareUrl(tid) {
  const u = new URL("index.html", location.href);
  u.searchParams.set("t", tid);
  u.searchParams.set("openExternalBrowser", "1"); // LINEで開いたとき、いつものブラウザーで開くための指定
  return u.href;
}
async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast("URLをコピーしました。");
  } catch {
    toast("コピーできませんでした。URLを長押しして選んでください。", true);
  }
}
