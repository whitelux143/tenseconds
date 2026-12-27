// 管理画面
import {
  connect, collection, deleteField, doc, getDocsFromServer, onAuthStateChanged, onSnapshot, orderBy, query,
  serverTimestamp, signInWithEmailAndPassword, signOut, updateDoc, writeBatch
} from "./firebase.js?v=3";
import { ADMIN_UID } from "./config.js?v=3";
import {
  AppError, askConfirm, clockText, explain, formatCs, formatDiff, h, keepAwake, measureClockOffset,
  onReturn, peek, rankRows, reconnect, resultList, revealAtMs, toast, transact, withTimeout
} from "./common.js?v=3";
import { STEP_SEC, TOP_SEC, groupRows, isAll, nextAtMs, overdue, phaseKey, showSounds } from "./show.js?v=3";
import { sound } from "./sound.js?v=3";
import { soundControls } from "./sound-ui.js?v=3";

sound.init("tenseconds:sound:admin");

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
  sound.setScene(null);
  sound.silence(false);
  showSounds(null, 0);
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
          h("em", { class: `chip ${t.phase === "published" ? "c-done" : "c-ready"}` }, t.phase !== "published" ? "受付中" : t.show && !isAll(t) ? "発表中" : "発表済み")));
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
          playerIds: ids, nextOrder: list.length, autoPublish: true, revealDelaySec: 15,
          stepSec: STEP_SEC, topSec: TOP_SEC, soundMode: "each"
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
  D = { tid, t: null, players: null, records: new Map(), result: null, live: false, showTimes: false, finalizing: false, autoError: null, tries: 0, ui: null, sheet: null, seenAt: null, stepping: false, stepRetryAt: 0, showError: null, bgmScene: "auto" };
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
    d.tLive = !s.metadata.fromCache;
    if (d.tLive || !d.t) setData(d, s.data()); // 手元の控えで新しい内容を上書きしない
    onData();
  }, fail));
  unsubs.push(onSnapshot(query(sub(tid, "players"), orderBy("order")), opt, (s) => {
    if (D !== d || (s.empty && s.metadata.fromCache)) return;
    d.pLive = !s.metadata.fromCache;
    if (d.pLive || !d.players) { d.players = s.docs.map((x) => ({ pid: x.id, ...x.data() })); d.checkedAt = Date.now(); }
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

  clockTimer = setInterval(tick, 250); // 時計の表示と「次の順位へ」の時刻合わせ
  keepAwake(true);
}

function setData(d, t) {
  d.t = t;
  d.checkedAt = Date.now();
  if (t.show?.step !== d.stepSeen) { d.stepSeen = t.show?.step; d.stepSeenAt = d.stepSeen > 0 ? Date.now() : 0; }
  showSounds(t, offset);
}

// 自動の知らせが止まったときの備え：大会と参加者の状況を直接読む
async function checkNow() {
  const d = D;
  if (!d?.t || !d.players || d.checking) return;
  d.checking = true;
  d.checkedAt = Date.now();
  try {
    const open = d.t.phase === "open";
    const [ts, rs, ...ps] = await peek(db, [tRef(d.tid), subDoc(d.tid, "results", "final"),
      ...(open ? d.t.playerIds.map((id) => subDoc(d.tid, "players", id)) : [])]);
    if (D === d && ts.exists()) {
      const brief = (list) => JSON.stringify(list.map((p) => [p.pid, p.stage, p.claimUid, p.excluded, p.name, p.attemptId]));
      const people = ps.filter((s) => s.exists()).map((s) => ({ pid: s.id, ...s.data() })).sort((a, b) => a.order - b.order);
      const changed = phaseKey(ts.data()) !== phaseKey(d.t) || (open && brief(people) !== brief(d.players)) || (rs.exists() && !d.result);
      if (changed) {
        setData(d, ts.data());
        if (open) d.players = people;
        d.result = rs.exists() ? rs.data() : null;
        onData();
        reconnect(db);
      }
    }
  } catch { /* 次の機会に確かめる */ }
  d.checking = false;
}
function watch(d) {
  if (document.hidden || d.stepping || (d.t.phase === "published" && (!d.t.show || (isAll(d.t) && d.result)))) return;
  const late = overdue(d.t, offset) || (d.t.phase === "published" && !d.result);
  if (!late) d.lateTries = 0;
  if (Date.now() - (d.checkedAt || 0) < (late ? Math.min(30000, 2500 * 2 ** (d.lateTries || 0)) : 30000)) return;
  if (late) d.lateTries = (d.lateTries || 0) + 1;
  checkNow();
}

const backButton = () => h("button", { type: "button", class: "btn btn-sub", onclick: () => go(null) }, "大会の一覧に戻る");

function onData() {
  const d = D;
  d.live = !!d.tLive && !!d.pLive;
  if (d.live) d.seenAt = Date.now();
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

// 困っている人 → 途中の人 の順に並べるための重み
const urgency = (p) => ({ "c-alert": 0, "c-unknown": 1, "c-play": 2, "c-ready": 3, "c-none": 4 }[statusOf(p)[1]] ?? 5);

function buildTournament(d) {
  const ui = {};
  const fold = (title, open, ...kids) => {
    const el = h("details", { class: "panel fold" }, h("summary", {}, title), h("div", { class: "fold-body" }, kids));
    el.open = open;
    return el;
  };
  ui.name = h("h1");
  ui.doneNum = h("b");
  ui.bar = h("div", { class: "bar", "aria-hidden": "true" });
  ui.summary = h("div", { class: "summary" }, h("p", { class: "done-count" }, "完了", ui.doneNum), ui.bar);
  ui.seen = h("p", { class: "sub" });
  ui.pub = h("section", { class: "panel" });
  ui.people = h("section", { class: "panel" });
  ui.todoHead = h("h2");
  ui.todo = h("ul", { class: "p-list" });
  ui.doneHead = h("h2");
  ui.done = h("ul", { class: "p-list" });
  ui.offHead = h("h2");
  ui.off = h("ul", { class: "p-list" });
  ui.timesBtn = h("button", { type: "button", class: "link-btn", onclick: () => { d.showTimes = !d.showTimes; paint(); } });
  ui.addBtn = h("button", { type: "button", class: "btn btn-sub", onclick: addPlayers }, "参加者を追加する");
  ui.people.append(ui.todoHead, ui.todo, ui.doneHead, ui.done, ui.offHead, ui.off,
    h("p", { class: "sub" }, "名前を押すと、再挑戦・受付解除・欠席の操作ができます。"), ui.timesBtn, ui.addBtn);

  const url = shareUrl(d.tid);
  ui.share = fold("参加者に送るURL", !d.players.some((p) => p.claimUid) && d.t.phase === "open",
    h("p", { class: "url" }, url),
    h("div", { class: "row" },
      h("button", { type: "button", class: "btn btn-main", onclick: () => copy(url) }, "コピー"),
      navigator.share ? h("button", { type: "button", class: "btn btn-sub", onclick: () => navigator.share({ title: d.t.name, url }).catch(() => {}) }, "共有") : null));

  ui.venue = h("input", { type: "checkbox", id: "venue", onchange: () => setting({ soundMode: ui.venue.checked ? "venue" : "each" }) });
  ui.bgmNote = h("p", { class: "sub", role: "status" });
  ui.bgmSel = h("select", { id: "bgmscene", onchange: () => { d.bgmScene = ui.bgmSel.value; syncSound(d); } },
    [["auto", "進み具合に合わせる"], ["reception", "受付のBGM"], ["waiting", "待機のBGM"], ["result", "結果発表のBGM"]]
      .map(([v, t]) => h("option", { value: v }, t)));
  ui.sound = fold("会場の音（この端末から流す）", false,
    h("label", { class: "switch", for: "venue" }, ui.venue, "会場モードにする"),
    h("p", { class: "sub" }, "参加者のスマホではBGMと発表の音を鳴らさず、この端末だけから流します。下の「効果音」「BGM」もオンにしてください。"),
    soundControls(() => paint()),
    h("label", { class: "field", for: "bgmscene" }, "流すBGM", ui.bgmSel),
    ui.bgmNote,
    h("p", { class: "sub" }, "だれかが練習・本番の計測をしている間は、曲が時間の手がかりになるため、BGMを自動で止めます。"));

  const pick = (id, label, list, key, init) => {
    const sel = h("select", { id, onchange: () => setting({ [key]: Number(sel.value) }) }, list.map((n) => h("option", { value: String(n) }, `${n}秒`)));
    ui.selects.push([sel, key, init]);
    return h("label", { class: "field", for: id }, label, sel);
  };
  ui.selects = [];
  ui.auto = h("input", { type: "checkbox", id: "auto", onchange: () => setting({ autoPublish: ui.auto.checked }) });
  ui.settings = fold("発表の設定", false,
    h("label", { class: "switch", for: "auto" }, ui.auto, "全員の本番が終わったら自動で発表を始める"),
    h("p", { class: "sub" }, "オフにすると、集計結果を確かめてから手動で始められます。"),
    pick("delay", "集計してから発表開始まで", [10, 15, 30, 60], "revealDelaySec", 15),
    pick("stepsec", "1組の表示時間", [3, 4, 5, 6, 8, 10], "stepSec", STEP_SEC),
    pick("topsec", "上位3組の表示時間", [5, 7, 10, 12, 15], "topSec", TOP_SEC));
  ui.manage = fold("大会名の変更・削除", false,
    h("button", { type: "button", class: "btn btn-sub", onclick: renameTournament }, "大会名を変える"),
    h("p", { class: "sub" }, "削除すると、参加者名と記録がすべて消えます。元に戻せません。"),
    h("button", { type: "button", class: "btn btn-danger-sub", onclick: deleteTournament }, "この大会を削除する"));

  ui.root = [
    ui.summary,
    h("section", { class: "title-row" },
      h("button", { type: "button", class: "link-btn", onclick: () => go(null) }, "← 大会の一覧"), ui.name,
      h("div", { class: "head" }, ui.seen, h("button", { type: "button", class: "link-btn", onclick: refresh }, "最新にする"))),
    ui.pub, ui.people, ui.share, ui.sound, ui.settings, ui.manage
  ];
  return ui;
}

function personRow(d, p) {
  const [label, cls] = statusOf(p);
  const rec = d.records.get(p.pid);
  return h("li", {}, h("button", { type: "button", onclick: () => openSheet(p.pid) },
    h("span", {}, p.name, d.showTimes && rec ? h("small", {}, `${formatCs(rec.cs)}秒（${formatDiff(rec.cs)}）`) : null),
    h("em", { class: `chip ${cls}` }, label)));
}

function paint() {
  const d = D;
  if (!d?.t || !d.players) return;
  if (!d.ui) { d.ui = buildTournament(d); $app.replaceChildren(...d.ui.root); }
  const { ui, t } = d;
  const list = active(d);
  const done = list.filter((p) => p.stage === "done");
  const todo = list.filter((p) => p.stage !== "done").sort((a, b) => urgency(a) - urgency(b) || a.order - b.order);
  const off = d.players.filter((p) => p.excluded);
  ui.name.textContent = t.name;
  ui.doneNum.textContent = `${done.length}／${list.length}人`;
  ui.seen.textContent = d.seenAt ? `${clockText(d.live ? Date.now() : d.seenAt)} ${d.live ? "受信中" : "の時点"}` : "";

  const key = JSON.stringify([d.showTimes, t.phase, d.players.map((p) => [p.pid, p.name, statusOf(p), d.records.get(p.pid)?.cs])]);
  if (key !== d.listKey) {
    d.listKey = key;
    ui.bar.replaceChildren(...[...done, ...todo].map((p) => h("i", { class: statusOf(p)[1] })));
    const put = (head, ul, people, title) => {
      head.textContent = title;
      head.hidden = ul.hidden = !people.length;
      ul.replaceChildren(...people.map((p) => personRow(d, p)));
    };
    put(ui.todoHead, ui.todo, todo, `まだ終わっていない人　${todo.length}人`);
    put(ui.doneHead, ui.done, done, `完了した人　${done.length}人`);
    put(ui.offHead, ui.off, off, `対象外の人　${off.length}人`);
    ui.timesBtn.textContent = d.showTimes ? "記録を隠す" : "記録を表示する";
    ui.addBtn.hidden = t.phase !== "open" || d.players.length >= MAX;
  }
  // 発表中は、発表の操作と結果だけに集中できるようにする
  ui.people.hidden = ui.share.hidden = t.phase === "published";

  const idle = (el) => document.activeElement !== el;
  if (idle(ui.auto)) ui.auto.checked = !!t.autoPublish;
  if (idle(ui.venue)) ui.venue.checked = t.soundMode === "venue";
  for (const [sel, k, init] of ui.selects) if (idle(sel)) sel.value = String(t[k] ?? init);

  paintPublish(d, list.length, done.length);
  syncSound(d);
  d.sheet?.();
}

// ---------- 会場の音 ----------
const measuring = (d) => d.t.phase === "open" && active(d).some((p) => {
  if (!["practicing", "playing"].includes(p.stage) || !p.stageAt) return false;
  return Date.now() + offset - p.stageAt.toMillis() < PLAYING_LIMIT_MS;
});
function syncSound(d) {
  const quiet = measuring(d);
  if (quiet !== d.quiet) { d.quiet = quiet; sound.silence(quiet); }
  const auto = d.t.phase === "published" ? "result" : d.players.some((p) => p.stage === "done") ? "waiting" : "reception";
  sound.setScene(d.bgmScene === "auto" ? auto : d.bgmScene);
  const text = !sound.bgm ? "" : quiet ? "計測中の人がいるため、止めています。"
    : sound.needsTap ? "画面を一度押すと鳴り始めます。"
      : sound.bgmMissing ? "この場面のBGMファイルは、まだ置かれていません。" : "";
  if (d.ui.bgmNote.textContent !== text) d.ui.bgmNote.textContent = text;
}

// ---------- 発表の操作 ----------
function paintPublish(d, total, done) {
  const { t, ui } = d;
  const show = t.phase === "published" ? t.show : null;
  const key = JSON.stringify([t.phase, t.autoPublish, total === done, done === 0, d.finalizing, d.autoError?.message, d.showError?.message,
    !!d.result, show?.step, show?.paused, d.live, d.stepping, d.preview, t.finalizedAt?.toMillis?.()]);
  if (key !== d.pubKey) {
    d.pubKey = key;
    ui.left = null;
    const kids = t.phase !== "published" ? openKids(d, done) : show ? showKids(d) : oldKids(d);
    ui.pub.replaceChildren(...kids.filter(Boolean));
  }
  if (ui.left) {
    const at = show ? nextAtMs(t) : revealAtMs(t);
    ui.left.textContent = String(Math.max(0, Math.ceil((at - Date.now() - offset) / 1000)));
  }
}
const b = (label, onclick, cls = "btn-main", disabled = false) => h("button", { type: "button", class: `btn ${cls}`, onclick, disabled }, label);

function openKids(d, done) {
  const { t } = d;
  return [
    h("h2", {}, "結果発表"),
    h("p", { class: "keep-open" }, t.autoPublish
      ? "全員の本番が終わると、自動で集計して発表を始めます。この画面を開いている間だけ進みます。"
      : "自動発表はオフです。集計結果を確かめてから、手動で始めます。"),
    d.finalizing ? h("p", { class: "loading" }, "集計しています…") : null,
    d.autoError ? h("p", { class: "notice" }, `集計できませんでした。${explain(d.autoError)}`) : null,
    b("集計して結果を確認する", manualPublish, "btn-main", d.finalizing || done === 0),
    done === 0 ? h("p", { class: "sub" }, "1人以上の本番が終わると押せます。") : null
  ];
}

const groupText = (g) => `${g.rank}位　${g.rows.map((r) => `${r.name}さん ${formatCs(r.cs)}秒`).join("、")}`;

function showKids(d) {
  const { t, ui } = d;
  const { step, total, paused } = t.show;
  const undo = b("発表を取り消して受付に戻す", reopen, "btn-danger-sub");
  if (isAll(t)) {
    return [h("h2", {}, "発表が終わりました"), h("p", { class: "sub" }, "参加者の画面には、全員の順位が出ています。この画面を閉じても大丈夫です。"),
      d.result ? resultList(d.result, null) : h("p", { class: "loading" }, "読み込んでいます…"), undo];
  }
  const groups = d.result ? groupRows(d.result.rows) : [];
  const now = groups[step - 1];
  const next = groups[step];
  if (!paused) ui.left = h("b");
  const busy = d.stepping || !d.live || !d.result;
  return [
    h("h2", {}, step === 0 ? "発表の準備ができました" : `発表中　${step}／${total}組`),
    now ? h("p", { class: "now" }, groupText(now)) : null,
    h("p", { class: "next" }, step === 0 ? (paused ? "まだ始まっていません。集計結果を確かめてください。" : ["発表開始まで ", ui.left, " 秒"])
      : paused ? "自動の進行を止めています。" : [step === total ? "全順位の表示まで " : "次の順位まで ", ui.left, " 秒"]),
    d.showError ? h("p", { class: "notice" }, `先へ進めませんでした。${explain(d.showError)} つながると続きから進みます。`) : null,
    step === 0
      ? b(paused ? "発表を始める" : "今すぐ始める", () => (paused ? control({ paused: false }) : advance("next")), "btn-main", busy)
      : b(step === total ? "全順位を表示" : "次の順位へ", () => advance("next"), "btn-main btn-big", busy),
    !paused ? b("いったん止める", () => control({ paused: true }), "btn-sub", busy)
      : step > 0 ? b("自動で進める", () => control({ paused: false }), "btn-sub", busy) : null,
    step < total ? b("全順位を表示", showAll, "btn-sub", busy) : null,
    !d.preview && next && step > 0 ? h("p", { class: "sub" }, `次は ${next.rank}位（${next.rows.length}人）`) : null,
    b(d.preview ? "集計結果を隠す" : "集計結果を確認する", () => { d.preview = !d.preview; paint(); }, "btn-sub"),
    d.preview ? (d.result ? [h("p", { class: "sub" }, "この一覧は管理者だけに見えています。"), resultList(d.result, null)] : h("p", { class: "loading" }, "読み込んでいます…")) : null,
    undo
  ].flat();
}

// 以前の方式で発表した大会
function oldKids(d) {
  const { t, ui } = d;
  const waiting = revealAtMs(t) > Date.now() + offset;
  if (waiting) { ui.left = h("b"); setTimeout(() => { d.pubKey = null; paint(); }, revealAtMs(t) - Date.now() - offset + 300); }
  return [h("h2", {}, "結果発表"), waiting ? h("p", { class: "next" }, ["発表まで ", ui.left, " 秒"]) : null,
    d.result ? resultList(d.result, null) : h("p", { class: "loading" }, "読み込んでいます…"),
    b("発表を取り消して受付に戻す", reopen, "btn-danger-sub")];
}

// 今の段階を確かめてから1つだけ進める。二度押し・複数端末・再送が重なっても、
// 「自分が見ていた段階」と違えば何もしないので、二重に進んだり最初に戻ったりしない。
async function advance(kind, auto = false) {
  const d = D;
  if (!d || d.stepping || !d.t.show) return;
  // 順位が切り替わった直後のタップは、前の画面へのタップとみなして無視する
  if (!auto && Date.now() - (d.stepSeenAt || 0) < 1000) return;
  const expect = d.t.show.step;
  const run = revealAtMs(d.t);
  d.stepping = true;
  paint();
  try {
    await transact(db, async (tx) => {
      const t = (await tx.get(tRef(d.tid))).data();
      if (t?.phase !== "published" || !t.show || revealAtMs(t) !== run || t.show.step !== expect) return;
      if (auto && t.show.paused) return;
      const res = await tx.get(subDoc(d.tid, "results", "final"));
      if (!res.exists()) throw new AppError("missing", "集計結果が見つかりません。発表を取り消して、集計し直してください。");
      const groups = groupRows(res.data().rows);
      const step = kind === "all" ? groups.length + 1 : expect + 1;
      tx.update(tRef(d.tid), { show: { ...t.show, step, total: groups.length, stepAt: serverTimestamp(), revealed: groups.slice(0, step) } });
    });
    d.showError = null;
  } catch (e) {
    d.showError = e;
    d.stepRetryAt = Date.now() + 3000;
  }
  d.stepping = false;
  if (D === d) paint();
}

function control(patch) {
  const d = D;
  return act(() => transact(db, async (tx) => {
    const t = (await tx.get(tRef(d.tid))).data();
    if (t?.phase !== "published" || !t.show || isAll(t)) return;
    tx.update(tRef(d.tid), { show: { ...t.show, ...patch, stepAt: serverTimestamp() } });
  }));
}

async function showAll() {
  if (await askConfirm({ title: "全順位を表示しますか？", body: "残りの順位を1組ずつ発表せず、参加者の画面に全員の順位を出します。", yes: "全順位を表示する" })) advance("all");
}

function tick() {
  const d = D;
  if (!d?.t || !d.players) return;
  showSounds(d.t, offset);
  paint();
  watch(d);
  const show = d.t.phase === "published" && d.t.show;
  if (!show || show.paused || isAll(d.t) || !d.live || d.stepping || Date.now() < d.stepRetryAt) return;
  // 画面ロックなどで何組分も遅れていても、進めるのは1組ずつ
  if (Date.now() + offset >= nextAtMs(d.t)) advance("next", true);
}

async function refresh() {
  const d = D;
  if (!d) return;
  await reconnect(db);
  if (D === d) { d.stepRetryAt = 0; onData(); checkNow(); }
}
onReturn(refresh);

async function setting(patch) {
  const d = D;
  try { await withTimeout(updateDoc(tRef(d.tid), patch)); } catch (e) { toast(explain(e), true); d.pubKey = null; paint(); }
}

// ---------- 集計と発表 ----------
// 同時に2回動いても、最初の1回だけが発表を確定する（phaseを読んでから書くため）
// 集計を保存するだけで、順位はまだ参加者に渡さない（show.step = 0）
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
    const ranked = rankRows(rows).map(({ pid, name, cs, diff, rank }) => ({ pid, name, cs, diff, rank }));
    tx.set(subDoc(tid, "results", "final"), {
      rows: ranked,
      noRecord: players.filter((p) => p.stage !== "done").map((p) => ({ pid: p.pid, name: p.name }))
    });
    tx.update(tRef(tid), {
      phase: "published", finalizedAt: serverTimestamp(),
      // 自動なら予定時刻に開始。手動なら、確認して「発表を始める」を押すまで止めておく
      show: { step: 0, total: groupRows(ranked).length, paused: !auto, stepAt: serverTimestamp(), revealed: [] }
    });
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
    d.preview = !auto;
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
    title: "ここで集計しますか？",
    body: missing.length
      ? [`まだ終わっていない人が${missing.length}人います：${missing.map((p) => `${p.name}さん`).join("、")}`, "この人たちは「記録なし」になり、以後は記録を送れません。", "参加者への発表は、次の画面で結果を確かめてから始めます。"]
      : ["全員の記録がそろっています。参加者への発表は、次の画面で結果を確かめてから始めます。"],
    yes: "集計する"
  });
  if (ok && D === d) publish(false);
}

async function reopen() {
  const d = D;
  const ok = await askConfirm({
    title: "発表を取り消しますか？",
    body: ["受付に戻り、再挑戦などの操作ができるようになります。参加者の画面からも結果が消えます。記録そのものは残ります。", "すぐに再発表されないよう、自動発表は切った状態になります。"],
    yes: "取り消す", danger: true
  });
  if (!ok) return;
  await act(() => transact(db, async (tx) => {
    const t = (await tx.get(tRef(d.tid))).data();
    if (t.phase !== "published") return;
    tx.delete(subDoc(d.tid, "results", "final"));
    tx.update(tRef(d.tid), { phase: "open", autoPublish: false, finalizedAt: deleteField(), show: deleteField() });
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
    if (!p || d.t.phase !== "open") return dlg.close(); // 発表が始まったら、操作パネルの邪魔をしない
    const rec = d.records.get(pid);
    const key = JSON.stringify([p.name, statusOf(p), p.claimUid, p.stage, rec?.cs, d.showTimes]);
    if (key === shown) return;
    shown = key;
    const b = (label, fn, cls = "btn-sub") => h("button", { type: "button", class: `btn ${cls}`, onclick: () => fn(p) }, label);
    const canRetry = ["interrupted", "playing", "done"].includes(p.stage) && !p.excluded;
    body.replaceChildren(...[
      h("h2", {}, `${p.name}さん`),
      h("p", {}, h("em", { class: `chip ${statusOf(p)[1]}` }, statusOf(p)[0])),
      h("p", { class: "sub" }, `最後の更新 ${p.stageAt ? clockText(p.stageAt.toMillis()) : "—"}　再挑戦の許可 ${p.retryCount}回`),
      rec ? h("p", {}, d.showTimes ? `記録 ${formatCs(rec.cs)}秒（${formatDiff(rec.cs)}）` : "記録は保存済みです（「記録を表示」で見られます）") : null,
      h("div", { class: "stack" },
        canRetry ? b("再挑戦を許可する", grantRetry, p.stage === "interrupted" ? "btn-main" : "btn-sub") : null,
        p.claimUid ? b("受付を解除する（端末の変更）", releaseClaim) : null,
        b(p.excluded ? "参加者に戻す" : "欠席・対象外にする", toggleExclude),
        b("名前を直す", renamePlayer),
        p.stage === "waiting" && !p.claimUid && d.players.length > MIN ? b("名簿から削除する", removePlayer, "btn-danger-sub") : null)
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
