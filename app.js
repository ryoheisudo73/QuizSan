// QuizSan — メインロジック
// Firebase SDK のバージョンは firebase-config.js と必ず揃えること
import {
  collection, doc, getDocs, query, where, writeBatch, updateDoc, addDoc, serverTimestamp,
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js";
import {
  ref, uploadBytes, deleteObject,
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-storage.js";
import {
  onAuthStateChanged, signInAnonymously, GoogleAuthProvider, linkWithPopup, signInWithPopup, signOut,
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js";

// ---------- 設定 ----------
// Gemini へは PDF を Base64 でインライン送信する。リクエスト全体の上限（約20MB）に対して
// Base64 は約1.33倍に膨らむため、ファイル単体の上限は 14MB に抑えている。
const MAX_FILE_MB = 14;
const MAX_PAGES = 10;
const MIN_QUESTIONS = 1;
const MAX_QUESTIONS = 50; // 多すぎるとAIの出力が長くなり、途中で切れやすくなる
const COMPREHENSIVE_MAX = 100; // 「網羅的に」選択時の上限（出力が途中で切れないための安全弁）
const GEMINI_MODEL = "gemini-3.5-flash";
const UPLOAD_TIMEOUT_MS = 30_000;
const GEMINI_TIMEOUT_MS = 180_000;
const SAVE_TIMEOUT_MS = 20_000;
const PDFJS_URL = "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.min.mjs";
const PDFJS_WORKER_URL = "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.worker.min.mjs";

const DIFFICULTY_LABEL = { basic: "基礎", standard: "標準", advanced: "応用" };
const TYPE_LABEL = { multiple_choice: "4択", short_answer: "一問一答" };

const $ = (id) => document.getElementById(id);

// ---------- Firebase 設定の読み込み ----------
let db, storage, auth, GEMINI_API_KEY;
try {
  ({ db, storage, auth, GEMINI_API_KEY } = await import("./firebase-config.js"));
  if (!auth) throw new Error("firebase-config.js で auth がエクスポートされていません。");
  // 既定では失敗時に最大10分リトライし続けて固まって見えるため、短くする
  storage.maxUploadRetryTime = UPLOAD_TIMEOUT_MS;
  storage.maxOperationRetryTime = UPLOAD_TIMEOUT_MS;
} catch (err) {
  showFatal(
    "Firebase の設定を読み込めませんでした。\n" +
    "firebase-config.example.js をコピーして firebase-config.js を作成し、設定値を記入してください。\n\n" +
    `詳細: ${err.message}`,
  );
  throw err;
}

// ---------- 状態 ----------
const state = {
  user: null,
  quizzes: [],
  file: null,          // { file, pages }
  play: null,          // { quiz, questions, index, results, isFullRun }
};

// ---------- 画面切り替え ----------
const views = ["home", "create", "play", "result"];
function show(name) {
  for (const v of views) $(`view-${v}`).hidden = v !== name;
  window.scrollTo({ top: 0 });
}

document.addEventListener("click", (e) => {
  const go = e.target.closest("[data-go]");
  if (go) goHome();
});
$("brand").addEventListener("click", () => {
  if (!$("view-play").hidden && !confirm("演習を中断して一覧へ戻りますか？")) return;
  goHome();
});

function goHome() {
  state.play = null;
  show("home");
  loadQuizzes();
}

// ---------- 認証 ----------
onAuthStateChanged(auth, (user) => {
  if (!user) {
    signInAnonymously(auth).catch((err) => {
      showFatal(`匿名ログインに失敗しました。Firebase コンソールで匿名認証を有効にしてください。\n詳細: ${err.message}`);
    });
    return;
  }
  state.user = user;
  renderAuth();
  if (!$("view-home").hidden) loadQuizzes();
});

function renderAuth() {
  const u = state.user;
  $("auth-status").textContent = u.isAnonymous ? "ゲスト（この端末のみ）" : (u.displayName || u.email || "ログイン中");
  $("btn-login").hidden = !u.isAnonymous;
  $("btn-logout").hidden = u.isAnonymous;
}

$("btn-login").addEventListener("click", async () => {
  const provider = new GoogleAuthProvider();
  try {
    // 匿名アカウントを Google アカウントへ昇格（作成済みのクイズを引き継ぐ）
    await linkWithPopup(state.user, provider);
    await state.user.reload();
    state.user = auth.currentUser;
    renderAuth();
    toast("Googleアカウントと連携しました");
  } catch (err) {
    if (err.code === "auth/credential-already-in-use") {
      if (!confirm("このGoogleアカウントは既に使われています。切り替えますか？\n（ゲストで作成したクイズは引き継がれません）")) return;
      await signInWithPopup(auth, provider).catch((e) => toast(`ログインに失敗しました: ${e.message}`, true));
    } else if (err.code !== "auth/popup-closed-by-user" && err.code !== "auth/cancelled-popup-request") {
      toast(`ログインに失敗しました: ${err.message}`, true);
    }
  }
});

$("btn-logout").addEventListener("click", async () => {
  if (!confirm("ログアウトしますか？")) return;
  await signOut(auth);
  goHome();
});

function requireUser() {
  if (!state.user) throw new Error("ログイン処理中です。少し待ってから再度お試しください。");
  return state.user.uid;
}

// ---------- ホーム：一覧 ----------
async function loadQuizzes() {
  if (!state.user) return;
  $("quiz-loading").hidden = false;
  try {
    const snap = await getDocs(query(collection(db, "quizzes"), where("ownerId", "==", state.user.uid)));
    state.quizzes = snap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => (b.createdAt?.toMillis?.() ?? 0) - (a.createdAt?.toMillis?.() ?? 0));
    renderQuizList();
  } catch (err) {
    toast(`一覧の取得に失敗しました: ${err.message}`, true);
  } finally {
    $("quiz-loading").hidden = true;
  }
}

function renderQuizList() {
  const list = $("quiz-list");
  list.replaceChildren();
  $("quiz-empty").hidden = state.quizzes.length > 0;

  for (const q of state.quizzes) {
    const card = el("article", "quiz-card");
    card.append(el("h3", "", q.title));

    const meta = el("div", "meta");
    meta.append(
      el("span", "chip", TYPE_LABEL[q.type] ?? "4択"),
      el("span", "chip", DIFFICULTY_LABEL[q.difficulty] ?? q.difficulty),
      el("span", "chip", `${q.questionCount}問`),
    );
    card.append(meta);
    card.append(el("p", "muted small", `${formatDate(q.createdAt)}・${q.sourceFileName ?? ""}`));

    const stats = el("div", "stats");
    stats.append(el("span", "", "前回の正答率"));
    stats.append(el("span", "rate", q.lastAccuracy == null ? "—" : `${Math.round(q.lastAccuracy * 100)}%`));
    card.append(stats);

    const actions = el("div", "actions");
    const play = el("button", "btn btn-primary btn-sm", "挑戦する");
    play.type = "button";
    play.addEventListener("click", () => startQuiz(q));
    const pdf = el("button", "btn btn-ghost btn-sm", "PDF");
    pdf.type = "button";
    pdf.title = "問題と解答・解説をPDFで出力";
    pdf.addEventListener("click", () => exportPdf(q));
    const del = el("button", "btn btn-danger btn-sm", "削除");
    del.type = "button";
    del.addEventListener("click", () => deleteQuiz(q));
    actions.append(play, pdf, del);
    card.append(actions);

    list.append(card);
  }
}

async function deleteQuiz(quiz) {
  if (!confirm(`「${quiz.title}」を削除しますか？\n問題・学習履歴・元のPDFもすべて削除されます。`)) return;
  showLoading("削除しています…");
  try {
    const uid = requireUser();
    const quizRef = doc(db, "quizzes", quiz.id);
    const [qs, as] = await Promise.all([
      getDocs(collection(quizRef, "questions")),
      getDocs(query(collection(db, "attempts"), where("ownerId", "==", uid), where("quizId", "==", quiz.id))),
    ]);
    const batch = writeBatch(db);
    qs.forEach((d) => batch.delete(d.ref));
    as.forEach((d) => batch.delete(d.ref));
    batch.delete(quizRef);
    await batch.commit();

    if (quiz.storagePath) {
      await deleteObject(ref(storage, quiz.storagePath)).catch((err) => {
        if (err.code !== "storage/object-not-found") console.warn("PDFの削除に失敗:", err);
      });
    }
    toast("削除しました");
    await loadQuizzes();
  } catch (err) {
    toast(`削除に失敗しました: ${err.message}`, true);
  } finally {
    hideLoading();
  }
}

// ---------- 作成画面 ----------
$("limit-note").textContent = `上限 ${MAX_FILE_MB}MB / ${MAX_PAGES}ページ以内`;

// 問題数：任意の数を入力、またはプリセットで選択
const countInput = $("count-input");
countInput.min = MIN_QUESTIONS;
countInput.max = MAX_QUESTIONS;
let comprehensive = false; // 「網羅的に」：問題数をAIに任せ、PDFの要点をすべて出題する

// 問題数を返す。網羅モードなら "all"、不正な入力なら null
function readCount() {
  if (comprehensive) return "all";
  const n = Number(countInput.value);
  return Number.isInteger(n) && n >= MIN_QUESTIONS && n <= MAX_QUESTIONS ? n : null;
}
function syncCountUI() {
  const n = readCount();
  for (const b of $("count-presets").children) {
    const active = b.dataset.count === "all" ? comprehensive : !comprehensive && Number(b.dataset.count) === n;
    b.classList.toggle("active", active);
    if (b.dataset.count === "all") b.setAttribute("aria-pressed", String(comprehensive));
  }
  countInput.disabled = comprehensive;
  $("count-note").textContent = comprehensive
    ? `PDFの重要事項（赤字があればすべての赤字）を漏れなく出題します。問題数はAIが決めます（最大${COMPREHENSIVE_MAX}問）`
    : `${MIN_QUESTIONS}〜${MAX_QUESTIONS}問の範囲で指定できます`;
  $("btn-generate").disabled = !state.file || n == null;
}
$("count-presets").addEventListener("click", (e) => {
  const b = e.target.closest("[data-count]");
  if (!b) return;
  if (b.dataset.count === "all") {
    comprehensive = !comprehensive;
  } else {
    comprehensive = false;
    countInput.value = b.dataset.count;
  }
  syncCountUI();
});
countInput.addEventListener("input", syncCountUI);

$("btn-new").addEventListener("click", () => {
  resetCreateForm();
  show("create");
});

const dropzone = $("dropzone");
["dragenter", "dragover"].forEach((t) => dropzone.addEventListener(t, (e) => {
  e.preventDefault();
  dropzone.classList.add("dragover");
}));
["dragleave", "drop"].forEach((t) => dropzone.addEventListener(t, (e) => {
  e.preventDefault();
  dropzone.classList.remove("dragover");
}));
dropzone.addEventListener("drop", (e) => {
  const file = e.dataTransfer?.files?.[0];
  if (file) selectFile(file);
});
$("file-input").addEventListener("change", (e) => {
  const file = e.target.files?.[0];
  if (file) selectFile(file);
});
$("btn-clear-file").addEventListener("click", (e) => {
  e.preventDefault();
  $("file-input").value = "";
  $("file-input").click();
});

function resetCreateForm() {
  state.file = null;
  comprehensive = false;
  $("create-form").reset();
  $("file-input").value = "";
  $("dropzone-body").hidden = false;
  $("file-info").hidden = true;
  dropzone.classList.remove("has-file");
  setFileError("");
  syncCountUI();
}

async function selectFile(file) {
  state.file = null;
  $("btn-generate").disabled = true;
  setFileError("");

  const isPdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name);
  if (!isPdf) return setFileError("PDFファイルを選択してください。");
  if (file.size > MAX_FILE_MB * 1024 * 1024) {
    return setFileError(`ファイルサイズが上限（${MAX_FILE_MB}MB）を超えています（${formatSize(file.size)}）。`);
  }

  const pages = await countPdfPages(file);
  if (pages != null && pages > MAX_PAGES) {
    return setFileError(`ページ数が上限（${MAX_PAGES}ページ）を超えています（${pages}ページ）。必要な範囲だけを切り出してください。`);
  }

  state.file = { file, pages };
  $("file-name").textContent = file.name;
  $("file-detail").textContent = `${formatSize(file.size)}${pages != null ? `・${pages}ページ` : ""}`;
  $("dropzone-body").hidden = true;
  $("file-info").hidden = false;
  dropzone.classList.add("has-file");
  syncCountUI();
}

function setFileError(msg) {
  $("file-error").textContent = msg;
  $("file-error").hidden = !msg;
}

async function countPdfPages(file) {
  const buffer = await file.arrayBuffer();
  try {
    const pdfjs = await import(PDFJS_URL);
    pdfjs.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_URL;
    const pdf = await pdfjs.getDocument({ data: new Uint8Array(buffer) }).promise;
    const n = pdf.numPages;
    pdf.destroy();
    return n;
  } catch (err) {
    // pdf.js が使えない場合の簡易判定（圧縮されたPDFでは数えられないことがある）
    console.warn("pdf.js でのページ数取得に失敗。簡易判定に切り替えます:", err);
    const text = new TextDecoder("latin1").decode(buffer);
    const m = text.match(/\/Type\s*\/Page(?![s\w])/g);
    return m ? m.length : null;
  }
}

$("create-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!state.file) return;
  const count = readCount();
  if (count == null) {
    toast(`問題数は${MIN_QUESTIONS}〜${MAX_QUESTIONS}の整数で指定してください`, true);
    return countInput.focus();
  }

  const form = new FormData(e.target);
  const options = {
    count,
    type: form.get("type"),
    difficulty: form.get("difficulty"),
  };
  const titleInput = $("title-input").value.trim();
  const { file } = state.file;

  let uploadPromise = Promise.resolve(null);
  try {
    const uid = requireUser();
    if (!GEMINI_API_KEY || GEMINI_API_KEY === "YOUR_API_KEY") {
      throw new Error("firebase-config.js に GEMINI_API_KEY が設定されていません。");
    }

    // PDFの保存（任意）はAI生成と並行して行い、失敗しても生成は続ける
    uploadPromise = uploadPdf(uid, file);

    showLoading("AIがPDFを読み込んで問題を作っています…");
    const base64 = await fileToBase64(file);
    const raw = await generateWithGemini(base64, options);
    const questions = normalizeQuestions(raw, options.type)
      .slice(0, options.count === "all" ? COMPREHENSIVE_MAX : options.count);
    if (questions.length === 0) throw new Error("問題を生成できませんでした。PDFの内容やページ範囲を見直してください。");

    showLoading("クイズを保存しています…");
    const storagePath = await uploadPromise;
    const title = titleInput || String(raw.title || "").trim() || file.name.replace(/\.pdf$/i, "");
    const quiz = await saveQuiz({
      ownerId: uid,
      title,
      sourceFileName: file.name,
      storagePath,
      questionCount: questions.length,
      difficulty: options.difficulty,
      type: options.type,
    }, questions);

    hideLoading();
    if (options.count === "all") {
      toast(`PDFの内容から ${questions.length}問を生成しました`);
    } else if (questions.length < options.count) {
      toast(`${options.count}問中 ${questions.length}問を生成しました`);
    }
    startQuiz(quiz, quiz.questions);
  } catch (err) {
    hideLoading();
    console.error(err);
    toast(err.message, true);
    // 生成に失敗したら、アップロード済みのPDFを片付ける
    uploadPromise.then((path) => {
      if (path) deleteObject(ref(storage, path)).catch(() => {});
    });
  }
});

// Firebase Storage が未作成（無料のSparkプランなど）の場合は保存をスキップする。
// 一度失敗したら、ページを開き直すまで再試行しない。
let storageUnavailable = false;
async function uploadPdf(uid, file) {
  if (storageUnavailable) return null;
  const path = `users/${uid}/pdfs/${Date.now()}_${sanitizeFileName(file.name)}`;
  try {
    await uploadBytes(ref(storage, path), file, { contentType: "application/pdf" });
    return path;
  } catch (err) {
    storageUnavailable = true;
    console.warn(`PDFを保存できませんでした（${err.code ?? err.message}）。クイズのみ保存します。`, err);
    return null;
  }
}

// ---------- Gemini ----------
function buildPrompt({ count, type, difficulty }) {
  const level = {
    basic: "基礎：教材に書かれている重要語句・定義をそのまま問う、易しめの問題",
    standard: "標準：重要事項の理解を確かめる、定期テストレベルの問題",
    advanced: "応用：複数の事項の関連や因果、計算・適用を問う、やや難しい問題",
  }[difficulty];

  const format = type === "multiple_choice"
    ? `- 形式: 4択問題。choices には選択肢をちょうど4つ入れる（「A.」などの記号は付けない）。
- answer には正解の選択肢の文字列を choices の要素と完全に一致させて入れる。
- 誤りの選択肢は、もっともらしいが明確に誤りであるものにする。`
    : `- 形式: 一問一答（記述）。答えが短い語句・数値で一意に定まる問題にする。
- answer には模範解答を簡潔に入れる。表記ゆれがある場合は「/」で区切って併記する（例: 徳川家康/家康）。
- choices は空配列にする。`;

  return `あなたは教材作成の専門家です。添付のPDF（参考書・問題集のページ）の内容だけを根拠に、確認テストを日本語で作成してください。

最優先ルール（赤字の答え）:
- PDF内に赤字（赤・朱色・ピンク系の文字。赤シートで隠す前提の語句）がある場合、それは教材が用意した「答え」である。
- 赤字がある場合は、赤字の語句そのものを answer とする問題を優先して作る。問題数が足りるなら、すべての問題を赤字から作る。
- 問題文は赤字を含む元の文・設問をもとに、赤字部分を「（　　）」などの空欄にするか、赤字の語句を問う形にする。
- 問題文に赤字の語句（答え）そのものや、答えがすぐ分かるヒントを含めない。
- 赤字の語句は改変・言い換えせず、教材の表記どおりに answer に入れる。
- 赤字が足りない場合のみ、赤字以外の重要事項から残りの問題を作る。赤字がない場合は通常どおり作る。

条件:
${count === "all"
    ? `- 問題数: 指定なし（網羅モード）。PDFに含まれる学習上の重要事項を、漏れなくすべて出題する。
  - 赤字がある場合は、赤字の語句1つにつき1問を作り、すべての赤字を出題する（同じ語句が複数回出る場合は1問にまとめる）。
  - 赤字がない場合は、重要語句・定義・人物・年代・公式・因果関係などを1項目1問として、PDF全体を網羅する。
  - ページの最初から最後まで、教材に出てくる順に出題する。
  - 水増しのための些末な問題や、同じ内容の言い換え問題は作らない。
  - 最大${COMPREHENSIVE_MAX}問まで。超える場合は重要度の高いものを優先する。`
    : `- 問題数: ${count}問（内容が足りない場合は作れる分だけ）`}
- 難易度: ${level}
${format}
- PDF内の図表・数式・太字・まとめ欄も読み取り、学習上重要なポイントを優先して出題する。
- 問題同士で内容が重複しないようにする。
- explanation には「なぜそれが正解なのか」を、教材の該当ポイントに触れながら2〜4文で簡潔に書く。
- 数式はなるべく通常の文字で表記する（例: x^2 + 3x = 0）。
- title には、この範囲を表す短いタイトル（20文字程度）を付ける。`;
}

function buildSchema(type) {
  const item = {
    type: "OBJECT",
    properties: {
      question: { type: "STRING" },
      answer: { type: "STRING" },
      explanation: { type: "STRING" },
    },
    required: ["question", "answer", "explanation"],
  };
  if (type === "multiple_choice") {
    item.properties.choices = { type: "ARRAY", items: { type: "STRING" }, minItems: 4, maxItems: 4 };
    item.required.push("choices");
    item.propertyOrdering = ["question", "choices", "answer", "explanation"];
  }
  return {
    type: "OBJECT",
    properties: {
      title: { type: "STRING" },
      questions: { type: "ARRAY", items: item },
    },
    required: ["title", "questions"],
  };
}

async function generateWithGemini(base64, options) {
  let res;
  try {
    res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`,
    {
      method: "POST",
      // 網羅モードは出力が長くなるため待ち時間を延ばす
      signal: AbortSignal.timeout(options.count === "all" ? GEMINI_TIMEOUT_MS * 2 : GEMINI_TIMEOUT_MS),
      headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_API_KEY },
      body: JSON.stringify({
        contents: [{
          role: "user",
          parts: [
            { inlineData: { mimeType: "application/pdf", data: base64 } },
            { text: buildPrompt(options) },
          ],
        }],
        generationConfig: {
          responseMimeType: "application/json",
          responseSchema: buildSchema(options.type),
          temperature: 0.4,
        },
      }),
    },
    );
  } catch (err) {
    if (err.name === "TimeoutError") {
      throw new Error("AIの応答が時間内に返りませんでした。ページ数や問題数を減らして再度お試しください。");
    }
    throw new Error(`AIに接続できませんでした: ${err.message}`);
  }

  if (!res.ok) {
    let detail = "";
    try { detail = (await res.json()).error?.message ?? ""; } catch { /* noop */ }
    throw new Error(`AIでの生成に失敗しました（${res.status}）${detail ? `: ${detail}` : ""}`);
  }

  const data = await res.json();
  const candidate = data.candidates?.[0];
  const text = candidate?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
  if (!text) {
    const reason = candidate?.finishReason || data.promptFeedback?.blockReason || "不明";
    throw new Error(`AIから結果が返されませんでした（理由: ${reason}）`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("AIの出力を読み取れませんでした。もう一度お試しください。");
  }
}

function normalizeQuestions(raw, type) {
  const out = [];
  for (const q of raw?.questions ?? []) {
    const question = String(q.question ?? "").trim();
    const explanation = String(q.explanation ?? "").trim();
    let answer = String(q.answer ?? "").trim();
    if (!question || !answer) continue;

    if (type === "multiple_choice") {
      const choices = (q.choices ?? []).map((c) => String(c).trim()).filter(Boolean);
      if (choices.length !== 4 || new Set(choices).size !== 4) continue;
      if (!choices.includes(answer)) {
        const match = choices.find((c) => normalizeAnswer(c) === normalizeAnswer(answer));
        const letter = "ABCD".indexOf(answer.toUpperCase());
        const num = Number(answer);
        if (match) answer = match;
        else if (letter >= 0 && answer.length === 1) answer = choices[letter];
        else if (Number.isInteger(num) && num >= 1 && num <= 4) answer = choices[num - 1];
        else continue;
      }
      // AIは正解を先頭に置きがちなので並びをシャッフル
      out.push({ type, question, choices: shuffle(choices), correctAnswer: answer, explanation });
    } else {
      out.push({ type, question, choices: [], correctAnswer: answer, explanation });
    }
  }
  return out;
}

// ---------- Firestore 保存 ----------
async function saveQuiz(meta, questions) {
  const quizRef = doc(collection(db, "quizzes"));
  const batch = writeBatch(db);
  batch.set(quizRef, { ...meta, createdAt: serverTimestamp(), lastAccuracy: null, lastAttemptAt: null });

  const saved = questions.map((q, i) => {
    const qRef = doc(collection(quizRef, "questions"));
    const data = { order: i + 1, ...q };
    batch.set(qRef, data);
    return { id: qRef.id, ...data };
  });
  // Firestore はサーバーに届かないと書き込み完了を待ち続けるため、時間で打ち切る
  await withTimeout(batch.commit(), SAVE_TIMEOUT_MS,
    "クイズを保存できませんでした。Firebaseコンソールで Firestore Database を作成し、ルールを公開しているか確認してから、ページを再読み込みしてください。");
  return { id: quizRef.id, ...meta, lastAccuracy: null, questions: saved };
}

async function fetchQuestions(quizId) {
  const snap = await getDocs(collection(db, "quizzes", quizId, "questions"));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => a.order - b.order);
}

// ---------- 演習 ----------
async function startQuiz(quiz, preloaded, onlyIds) {
  let questions = preloaded;
  if (!questions) {
    showLoading("問題を読み込んでいます…");
    try {
      questions = await fetchQuestions(quiz.id);
    } catch (err) {
      hideLoading();
      return toast(`問題の取得に失敗しました: ${err.message}`, true);
    }
    hideLoading();
  }
  const all = questions;
  if (onlyIds) questions = all.filter((q) => onlyIds.includes(q.id));
  if (questions.length === 0) return toast("出題できる問題がありません", true);

  state.play = { quiz, allQuestions: all, questions, index: 0, results: [], isFullRun: !onlyIds };
  $("play-title").textContent = quiz.title;
  show("play");
  renderQuestion();
}

function renderQuestion() {
  const p = state.play;
  const q = p.questions[p.index];
  const total = p.questions.length;

  $("progress-text").textContent = `${p.index + 1} / ${total} 問目`;
  $("progress-bar").style.width = `${(p.index / total) * 100}%`;
  $("question-text").textContent = q.question;
  $("feedback").hidden = true;

  const choices = $("choices");
  choices.replaceChildren();
  const isMC = q.type === "multiple_choice";
  choices.hidden = !isMC;
  $("short-form").hidden = isMC;

  if (isMC) {
    q.choices.forEach((c, i) => {
      const btn = el("button", "choice");
      btn.type = "button";
      btn.dataset.value = c;
      btn.append(el("span", "choice-key", String(i + 1)), el("span", "choice-text", c));
      btn.addEventListener("click", () => answerChoice(c));
      choices.append(btn);
    });
  } else {
    $("short-input").value = "";
    $("short-input").disabled = false;
    $("short-form").querySelector("button").disabled = false;
    $("short-input").focus();
  }
}

function answerChoice(value) {
  const p = state.play;
  const q = p.questions[p.index];
  if (p.results[p.index]) return;
  const correct = value === q.correctAnswer;

  for (const btn of $("choices").children) {
    btn.disabled = true;
    if (btn.dataset.value === q.correctAnswer) btn.classList.add("correct");
    else if (btn.dataset.value === value) btn.classList.add("wrong");
    else btn.classList.add("dim");
  }
  recordAnswer(value, correct);
}

$("short-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const p = state.play;
  if (!p || p.results[p.index]) return;
  const value = $("short-input").value.trim();
  if (!value) return $("short-input").focus();
  const q = p.questions[p.index];
  const accepted = q.correctAnswer.split(/[/／|｜]/).map(normalizeAnswer).filter(Boolean);
  const correct = accepted.includes(normalizeAnswer(value));

  $("short-input").disabled = true;
  $("short-form").querySelector("button").disabled = true;
  recordAnswer(value, correct);
});

function recordAnswer(userAnswer, correct) {
  const p = state.play;
  const q = p.questions[p.index];
  p.results[p.index] = { questionId: q.id, userAnswer, correct };
  renderFeedback();
  $("btn-next").textContent = p.index + 1 < p.questions.length ? "次の問題へ" : "結果を見る";
  $("feedback").hidden = false;
  $("btn-next").focus({ preventScroll: true });
  $("feedback").scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function renderFeedback() {
  const p = state.play;
  const q = p.questions[p.index];
  const r = p.results[p.index];
  const badge = $("feedback-badge");
  badge.textContent = r.correct ? "○" : "×";
  badge.className = `badge ${r.correct ? "ok" : "ng"}`;
  $("feedback-label").textContent = r.correct ? "正解！" : "不正解";
  $("feedback-answer").textContent = `正解：${q.correctAnswer}`;
  $("feedback-explanation").textContent = q.explanation || "（解説なし）";

  // 記述式は表記ゆれがあるため、自己判定で上書きできるようにする
  const override = $("btn-override");
  override.hidden = q.type !== "short_answer";
  override.textContent = r.correct ? "不正解にする" : "正解にする";
}

$("btn-override").addEventListener("click", () => {
  const r = state.play.results[state.play.index];
  r.correct = !r.correct;
  renderFeedback();
});

$("btn-next").addEventListener("click", () => {
  const p = state.play;
  if (p.index + 1 < p.questions.length) {
    p.index++;
    renderQuestion();
  } else {
    finishQuiz();
  }
});

$("btn-quit").addEventListener("click", () => {
  if (confirm("演習を中断して一覧へ戻りますか？（結果は保存されません）")) goHome();
});

document.addEventListener("keydown", (e) => {
  const p = state.play;
  if ($("view-play").hidden || !p) return;
  if (e.target.tagName === "INPUT") return;
  const q = p.questions[p.index];
  if (!p.results[p.index] && q.type === "multiple_choice" && /^[1-4]$/.test(e.key)) {
    answerChoice(q.choices[Number(e.key) - 1]);
  }
});

// ---------- 結果 ----------
async function finishQuiz() {
  const p = state.play;
  const total = p.questions.length;
  const score = p.results.filter((r) => r.correct).length;
  const wrong = p.results.filter((r) => !r.correct);

  $("progress-bar").style.width = "100%";
  $("result-title").textContent = p.isFullRun ? p.quiz.title : `${p.quiz.title}（間違えた問題）`;
  $("result-score").textContent = score;
  $("result-total").textContent = total;
  $("result-rate").textContent = `正答率 ${Math.round((score / total) * 100)}%`;
  $("btn-retry-wrong").hidden = wrong.length === 0;
  $("wrong-heading").textContent = wrong.length ? `間違えた問題（${wrong.length}問）` : "全問正解です！";

  const list = $("wrong-list");
  list.replaceChildren();
  for (const r of wrong) {
    const q = p.questions.find((x) => x.id === r.questionId);
    const item = el("div", "wrong-item");
    item.append(el("p", "q", q.question));
    const dl = el("dl");
    dl.append(el("dt", "", "あなたの解答"), el("dd", "", r.userAnswer), el("dt", "", "正解"), el("dd", "", q.correctAnswer));
    item.append(dl);
    if (q.explanation) item.append(el("p", "exp", q.explanation));
    list.append(item);
  }
  show("result");

  try {
    const uid = requireUser();
    await addDoc(collection(db, "attempts"), {
      ownerId: uid,
      quizId: p.quiz.id,
      score,
      total,
      wrongQuestionIds: wrong.map((r) => r.questionId),
      isFullRun: p.isFullRun,
      completedAt: serverTimestamp(),
    });
    if (p.isFullRun) {
      await updateDoc(doc(db, "quizzes", p.quiz.id), {
        lastAccuracy: score / total,
        lastAttemptAt: serverTimestamp(),
      });
    }
  } catch (err) {
    toast(`学習履歴の保存に失敗しました: ${err.message}`, true);
  }
}

$("btn-retry").addEventListener("click", () => {
  const p = state.play;
  startQuiz(p.quiz, p.allQuestions);
});
$("btn-retry-wrong").addEventListener("click", () => {
  const p = state.play;
  const ids = p.results.filter((r) => !r.correct).map((r) => r.questionId);
  startQuiz(p.quiz, p.allQuestions, ids);
});

$("btn-result-pdf").addEventListener("click", () => {
  const p = state.play;
  exportPdf(p.quiz, p.allQuestions);
});

// ---------- PDF出力 ----------
// ブラウザの印刷機能で「PDFに保存」する。日本語フォントを別途読み込まずに済み、スマホでも使える。
async function exportPdf(quiz, preloaded) {
  let questions = preloaded;
  if (!questions) {
    showLoading("PDFを準備しています…");
    try {
      questions = await fetchQuestions(quiz.id);
    } catch (err) {
      return toast(`問題の取得に失敗しました: ${err.message}`, true);
    } finally {
      hideLoading();
    }
  }
  if (!questions.length) return toast("出力できる問題がありません", true);

  renderPrintArea(quiz, questions);

  // 保存時のファイル名にはページタイトルが使われる
  const originalTitle = document.title;
  document.title = `${quiz.title}_問題と解答`.replace(/[\\/:*?"<>|]/g, "_");
  const cleanup = () => {
    document.title = originalTitle;
    $("print-area").replaceChildren();
    window.removeEventListener("afterprint", cleanup);
  };
  window.addEventListener("afterprint", cleanup);
  window.print();
}

function renderPrintArea(quiz, questions) {
  const area = $("print-area");
  area.replaceChildren();

  const metaText = [
    TYPE_LABEL[quiz.type] ?? "4択",
    `難易度：${DIFFICULTY_LABEL[quiz.difficulty] ?? quiz.difficulty}`,
    `全${questions.length}問`,
    quiz.sourceFileName ? `出典：${quiz.sourceFileName}` : "",
  ].filter(Boolean).join("　｜　");

  // 問題編
  const qSection = el("section", "print-section");
  const head = el("header", "print-head");
  head.append(el("h1", "", quiz.title), el("p", "print-meta", metaText));
  const nameRow = el("div", "print-name");
  nameRow.append(el("span", "", "実施日　　　年　　月　　日"), el("span", "", "得点　　　／ " + questions.length));
  head.append(nameRow);
  qSection.append(head, el("h2", "", "問題"));

  questions.forEach((q, i) => {
    const item = el("div", "print-q");
    const stem = el("p", "print-stem");
    stem.append(el("span", "print-num", `問${i + 1}`), document.createTextNode(q.question));
    item.append(stem);
    if (q.type === "multiple_choice") {
      const ol = el("ol", "print-choices");
      q.choices.forEach((c) => ol.append(el("li", "", c)));
      item.append(ol);
    } else {
      item.append(el("div", "print-blank", "答："));
    }
    qSection.append(item);
  });

  // 解答・解説編（改ページ）
  const aSection = el("section", "print-section print-answers");
  aSection.append(el("h2", "", `解答・解説　—　${quiz.title}`));
  questions.forEach((q, i) => {
    const item = el("div", "print-a");
    const ans = el("p", "print-answer");
    ans.append(el("span", "print-num", `問${i + 1}`));
    if (q.type === "multiple_choice") {
      const idx = q.choices.indexOf(q.correctAnswer);
      ans.append(document.createTextNode(`正解：${idx >= 0 ? `(${idx + 1}) ` : ""}${q.correctAnswer}`));
    } else {
      ans.append(document.createTextNode(`正解：${q.correctAnswer}`));
    }
    item.append(ans);
    item.append(el("p", "print-q-ref", q.question));
    if (q.explanation) item.append(el("p", "print-exp", q.explanation));
    aSection.append(item);
  });

  area.append(qSection, aSection);
}

// ---------- ユーティリティ ----------
function el(tag, className = "", text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function normalizeAnswer(s) {
  return String(s)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s、。,.・「」『』()（）[\]【】"'“”‘’]/g, "");
}

function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.onerror = () => reject(new Error("PDFの読み込みに失敗しました。"));
    reader.readAsDataURL(file);
  });
}

function sanitizeFileName(name) {
  return name.replace(/[\\/#?%*:|"<>\s]+/g, "_").slice(-100);
}

function formatSize(bytes) {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)}MB` : `${Math.ceil(bytes / 1024)}KB`;
}

function formatDate(ts) {
  const d = ts?.toDate?.();
  if (!d) return "";
  return d.toLocaleDateString("ja-JP", { year: "numeric", month: "short", day: "numeric" });
}

function showLoading(text) {
  $("loading-text").textContent = text;
  $("loading").hidden = false;
}
function hideLoading() {
  $("loading").hidden = true;
}

let toastTimer;
function toast(msg, isError = false) {
  const t = $("toast");
  t.textContent = msg;
  t.className = `toast${isError ? " error" : ""}`;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, isError ? 6000 : 3000);
}

function showFatal(msg) {
  const f = document.getElementById("fatal");
  f.textContent = msg;
  f.hidden = false;
  document.getElementById("quiz-loading").hidden = true;
}
