// ===== 接続設定 =====
// ここの値は公開ファイルに載せて問題ない「接続先の住所」です。
// パスワードや秘密鍵は、ここにも他のファイルにも絶対に書かないでください。

export const firebaseConfig = {
  apiKey: "AIzaSyB9R3SZ6bCXoZA1Zun3JYnMLOUJam53IpY",
  authDomain: "minigame-party-ffdbd.firebaseapp.com",
  projectId: "minigame-party-ffdbd",
  storageBucket: "minigame-party-ffdbd.firebasestorage.app",
  messagingSenderId: "901870186156",
  appId: "1:901870186156:web:97b83a6eaf04f4b040b909"
};

// 管理者のUID。変更するときは firestore.rules の中のUIDも同じ値に変えてください。
export const ADMIN_UID = "AbT4pl6rf7b2JSAzoG21EsDX8g82";
