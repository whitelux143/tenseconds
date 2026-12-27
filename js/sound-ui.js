// 音の設定（参加者画面と管理画面で共通）
import { h } from "./common.js?v=2";
import { sound } from "./sound.js?v=2";

export const SOUND_HELP = "音が出ない場合は、消音モード・音量・接続先（Bluetoothのイヤホンやスピーカー）を確認してください。";

export function testButton() {
  const msg = h("p", { class: "sub", role: "status" }, SOUND_HELP);
  const b = h("button", {
    type: "button", class: "btn btn-sub",
    onclick: async () => {
      b.disabled = true;
      const ok = await sound.test();
      b.disabled = false;
      msg.textContent = ok
        ? `テスト音を鳴らしました。${SOUND_HELP}`
        : "この端末では音を始められませんでした。もう一度押すか、ページを読み込み直してください。音がなくても遊べます。";
      msg.className = ok ? "sub" : "notice";
    }
  }, "音をテストする");
  return [b, msg];
}

export function soundControls(onChange = () => {}) {
  let n = 0;
  const line = (label, key, volKey, trySound) => {
    const id = `snd-${key}-${n++}`;
    const range = h("input", {
      type: "range", min: 0, max: 100, value: Math.round(sound[volKey] * 100), disabled: !sound[key], "aria-label": `${label}の音量`,
      oninput: () => sound.set({ [volKey]: range.value / 100 }),
      onchange: () => { if (trySound) sound.play("tap"); }
    });
    const sw = h("input", {
      type: "checkbox", id, checked: sound[key],
      onchange: () => { sound.set({ [key]: sw.checked }); range.disabled = !sw.checked; if (trySound) sound.play("tap"); onChange(); }
    });
    return h("div", { class: "sound-line" }, h("label", { class: "switch", for: id }, sw, label), range);
  };
  return h("div", { class: "stack" }, line("効果音", "on", "volume", true), line("BGM", "bgm", "bgmVolume", false), testButton());
}
