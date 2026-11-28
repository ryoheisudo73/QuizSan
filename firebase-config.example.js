// 【GitHub公開用テンプレート】実際の値はここに書かないこと。
// このファイルをコピーして firebase-config.js を作成し、そちらに実際の値を記入してください。
//   cp firebase-config.example.js firebase-config.js
// firebase-config.js は .gitignore で除外されています。
import { initializeApp } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js";
import { getFirestore } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js";
import { getStorage } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-storage.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js";

const firebaseConfig = {
  apiKey: "",
  authDomain: "",
  projectId: "",
  storageBucket: "",
  messagingSenderId: "",
  appId: "",
};

export const app = initializeApp(firebaseConfig);
export const db = getFirestore(app);
export const storage = getStorage(app);
export const auth = getAuth(app);
export const GEMINI_API_KEY = "YOUR_API_KEY"; // 本番公開時はCloud Functions経由に移行
