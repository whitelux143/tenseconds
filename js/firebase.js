// Firebase公式Web SDKの読み込み口（バージョンを変えるときは3行とも同じ番号に）
// ?v=3 は、更新の直後に古いファイルと新しいファイルが混ざるのを防ぐ番号です。
import { initializeApp } from "https://www.gstatic.com/firebasejs/13.5.1/firebase-app.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/13.5.1/firebase-auth.js";
import { initializeFirestore } from "https://www.gstatic.com/firebasejs/13.5.1/firebase-firestore.js";
import { firebaseConfig } from "./config.js?v=3";

export * from "https://www.gstatic.com/firebasejs/13.5.1/firebase-auth.js";
export {
  collection, doc, getDocFromServer, getDocsFromServer, onSnapshot, orderBy, query,
  runTransaction, serverTimestamp, setDoc, updateDoc, writeBatch, deleteField, disableNetwork, enableNetwork
} from "https://www.gstatic.com/firebasejs/13.5.1/firebase-firestore.js";

// Safari 26.4以降には、サーバーからの知らせを最大30秒ほど届けないことがある不具合がある。
// https://github.com/firebase/firebase-js-sdk/issues/9789
// そのため、知らせのたびに通信を区切る方式（ロングポーリング）に切り替える。
// iPhone・iPadでは、ChromeやLINEの中のブラウザーもSafariと同じ仕組みで動く。
const WEBKIT_SETTINGS = { experimentalForceLongPolling: true, useFetchStreams: false };
function isWebKit() {
  const ua = navigator.userAgent;
  const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  return ios || (/Safari\//.test(ua) && !/Chrome|Chromium|Android/.test(ua));
}

// 参加者用と管理者用でログイン状態を分ける。
// 同じブラウザで両方のページを開いても、互いにログアウトさせない。
export function connect(role) {
  const app = initializeApp(firebaseConfig, role);
  return { auth: getAuth(app), db: initializeFirestore(app, isWebKit() ? WEBKIT_SETTINGS : {}) };
}
