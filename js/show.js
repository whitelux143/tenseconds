// 下位から1組ずつの結果発表。参加者画面と管理画面で同じ計算を使う
import { formatCs, formatDiff, h, revealAtMs } from "./common.js?v=3";
import { sound } from "./sound.js?v=3";

export const STEP_SEC = 4; // 通常の1組（初期値）
export const TOP_SEC = 7;  // 上位3組（初期値）
const DRUMROLL_MS = 4000;

// 順位の表を「同順位で1組」にまとめ、下位から並べる
export function groupRows(rows) {
  const groups = [];
  for (const r of rows) {
    const g = groups[groups.length - 1];
    if (g && g.rank === r.rank) g.rows.push(r);
    else groups.push({ rank: r.rank, rows: [r] });
  }
  return groups.reverse();
}

// show.step … 0:発表前  1〜total:その組を発表中  total+1:全順位を表示
export const isAll = (t) => t.show.step > t.show.total;
export function nextAtMs(t) {
  const { step, total, stepAt } = t.show;
  if (step === 0) return stepAt.toMillis() + t.revealDelaySec * 1000;
  const top = step > total - 3;
  return stepAt.toMillis() + (top ? t.topSec ?? TOP_SEC : t.stepSec ?? STEP_SEC) * 1000;
}

export function groupView(group, myPid) {
  const mine = group.rows.some((r) => r.pid === myPid);
  return h("div", { class: `group${group.rank === 1 ? " is-first" : ""}${group.rows.length > 2 ? " is-many" : ""}` },
    h("p", { class: "group-rank" }, h("b", {}, String(group.rank)), "位"),
    group.rows.length > 1 ? h("p", { class: "group-tie" }, `同じ順位が${group.rows.length}人`) : null,
    group.rows.map((r) => h("div", { class: "group-row" },
      h("p", { class: "group-name" }, `${r.name}さん`),
      h("p", { class: "group-time" }, h("b", {}, formatCs(r.cs)), "秒"),
      h("p", { class: "group-diff" }, formatDiff(r.cs)))),
    mine ? h("p", { class: "group-me" }, "あなたの順位です") : null);
}

// 発表の進み具合が同じかどうか
export const phaseKey = (t) => JSON.stringify([t?.phase, t?.finalizedAt?.toMillis?.(), t?.show?.step, t?.show?.paused, t?.soundMode]);
// 次へ進む予定の時刻を過ぎているか
export const overdue = (t, offset) => t?.phase === "published" && !!t.show && !t.show.paused && !isAll(t)
  && Date.now() + offset > nextAtMs(t) + 2500;

// 発表の進み具合に合わせた音。開き直したときに、過ぎた分の音は鳴らさない
let seen = null;
let drummed = null;
export function showSounds(t, offset) {
  if (t?.phase !== "published" || !t.show) { seen = null; return; }
  const { step, total, paused } = t.show;
  const run = revealAtMs(t);
  const key = `${run}:${step}`;
  if (seen && seen.key !== key && seen.run === run && step > seen.step && step <= total) {
    sound.stopSfx();
    sound.play(step === total ? "fanfare" : "reveal");
  }
  seen = { key, run, step };
  if (!paused && (step === 0 || step === total - 1) && drummed !== key) {
    const left = nextAtMs(t) - Date.now() - offset;
    if (left <= DRUMROLL_MS && left > 500) { drummed = key; sound.play("drumroll"); }
  }
}
