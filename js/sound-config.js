// ===== 音源ファイルの設定 =====
// soundsフォルダーに同じ名前のファイルを置くと、その音が使われます。
// 別の名前や形式（m4a、wavなど）を使うときは、右側の "sounds/…" を書き換えてください。

// 効果音：ファイルがない場合は、アプリ内蔵の電子音が鳴ります
export const SOUND_FILES = {
  tap: "sounds/tap.mp3",           // ボタン操作          0.1〜0.3秒
  count: "sounds/count.mp3",       // 開始前の3・2・1     0.1〜0.4秒（0.6秒ごとに3回鳴る）
  stop: "sounds/stop.mp3",         // ストップした瞬間    0.2〜0.6秒
  saved: "sounds/saved.mp3",       // 保存完了            0.5〜1.5秒
  drumroll: "sounds/drumroll.mp3", // 発表開始と1位の直前 4秒
  reveal: "sounds/reveal.mp3",     // 順位が出るたび      0.5〜1.5秒
  fanfare: "sounds/fanfare.mp3"    // 1位の発表           3〜6秒
};

// BGM：ファイルがない場合は何も鳴りません（ゲームは動きます）
export const BGM_FILES = {
  reception: "sounds/bgm-reception.mp3", // 受付      30〜60秒（くり返し）
  waiting: "sounds/bgm-waiting.mp3",     // 待機      30〜60秒（くり返し）
  result: "sounds/bgm-result.mp3"        // 結果発表  30〜90秒（くり返し）
};
