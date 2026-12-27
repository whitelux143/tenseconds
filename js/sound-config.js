// ===== 音源ファイルの設定 =====
// soundsフォルダーに同じ名前のファイルを置くと、その音に差し替わります。
// ファイルがない場合は、アプリ内蔵の電子音が鳴ります（ゲームは止まりません）。

export const SOUND_FILES = {
  tap: "sounds/tap.mp3",           // ボタン操作        0.1〜0.3秒
  count: "sounds/count.mp3",       // 開始前の3・2・1   0.1〜0.4秒（0.6秒ごとに3回鳴る）
  stop: "sounds/stop.mp3",         // ストップした瞬間  0.2〜0.6秒
  saved: "sounds/saved.mp3",       // 保存完了          0.5〜1.5秒
  drumroll: "sounds/drumroll.mp3", // 発表直前          4秒
  fanfare: "sounds/fanfare.mp3"    // 結果発表          3〜6秒
};
