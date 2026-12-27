// Firebase公式Web SDKの読み込み口（バージョンを変えるときは3行とも同じ番号に）
// ?v=2 は、更新の直後に古いファイルと新しいファイルが混ざるのを防ぐ番号です。
import { initializeApp } from "https://www.gstatic.com/firebasejs/13.5.1/firebase-app.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/13.5.1/firebase-auth.js";
import { getFirestore } from "https://www.gstatic.com/firebasejs/13.5.1/firebase-firestore.js";
import { firebaseConfig } from "./config.js?v=2";

export * from "https://www.gstatic.com/firebasejs/13.5.1/firebase-auth.js";
export {
  collection, doc, getDocFromServer, getDocsFromServer, onSnapshot, orderBy, query,
  runTransaction, serverTimestamp, setDoc, updateDoc, writeBatch, deleteField, disableNetwork, enableNetwork
} from "https://www.gstatic.com/firebasejs/13.5.1/firebase-firestore.js";

// 参加者用と管理者用でログイン状態を分ける。
// 同じブラウザで両方のページを開いても、互いにログアウトさせない。
export function connect(role) {
  const app = initializeApp(firebaseConfig, role);
  return { auth: getAuth(app), db: getFirestore(app) };
}
