# QuizSan（クイズさん）

参考書・問題集をスキャンしたPDFをアップロードするだけで、確認テスト（問題・解答・解説）を自動生成し、反復学習できるWebアプリです。
PDFはAI（Gemini）が画像のまま読み取るため、図表・数式・赤字を含むページにも対応します。

## 主な機能

- **PDFからクイズを自動生成**
  - ドラッグ＆ドロップ、またはファイル選択でPDFを読み込みます（14MB / 10ページ以内）。
  - 出題形式は「4択」か「一問一答（記述）」、難易度は「基礎 / 標準 / 応用」から選べます。
  - 問題数は 1〜50問の任意の数を指定できます。「**網羅的に**」を選ぶと、PDFの重要事項を漏れなく出題します（問題数はAIが決め、最大100問）。
  - 赤字で答えが書かれた問題集では、**赤字の語句を答えにした問題**を優先して作ります。
- **演習**
  - 1問ずつ解き、その場で ○ / × と正解・解説を確認できます。
  - 4択は数字キー（1〜4）でも解答できます。
  - 一問一答は表記ゆれを吸収して自動判定し、「正解にする / 不正解にする」で自己判定に切り替えられます。
- **結果・復習**
  - 結果画面に、スコアと正答率、間違えた問題の一覧を表示します。
  - 「もう一度解く」「間違えた問題だけ解く」で、すぐに復習できます。
  - 一覧画面で、作成日・問題数・前回の正答率を確認できます。
- **PDF出力**
  - 問題と解答・解説を、A4のPDFに出力できます。問題のあとに改ページして、解答・解説が続きます。
  - ブラウザの印刷画面で「PDFに保存」を選びます。スマートフォンでも使えます。
- **アカウント**
  - 初回は自動でゲスト（匿名）としてログインします。
  - 「Googleでログイン」で連携すると、作ったクイズを引き継いだまま、ほかの端末でも使えます。

## 技術構成

| レイヤー | 採用技術 |
| --- | --- |
| フロントエンド | HTML / CSS / JavaScript（ES Modules、ビルド不要） |
| データベース | Cloud Firestore（Firebase SDK v13.4.0） |
| ファイル保管 | Firebase Storage（任意） |
| AI | Gemini API（`gemini-3.5-flash`） |
| 認証 | Firebase Authentication（匿名 / Google） |
| PDFのページ数判定 | pdf.js（CDNから読み込み） |

## ファイル構成

| ファイル | 役割 |
| --- | --- |
| `index.html` / `style.css` | 画面（一覧 / 作成 / 演習 / 結果）、PDF出力用の印刷レイアウト |
| `app.js` | メインロジック（PDFの検証、Geminiの呼び出し、演習、履歴の保存、PDF出力） |
| `firebase-config.js` | **GitHub非公開**（`.gitignore` で除外）。Firebaseの設定とGemini APIキー |
| `firebase-config.example.js` | 上記のテンプレート。実際の値は書かないこと |
| `firestore.rules` / `storage.rules` | 本人だけがアクセスできるようにするセキュリティルール |
| `firebase.json` | ルールとHostingのデプロイ設定 |

## セットアップ

### 1. Firebaseプロジェクトの準備

1. [Firebaseコンソール](https://console.firebase.google.com/) でプロジェクトを作成し、Webアプリを登録します。
2. **Authentication** →「ログイン方法」で、**匿名**（必須）と **Google**（任意）を有効にします。
3. **Firestore Database** →「データベースを作成」を押します。
   - 「Realtime Database」とは別物なので注意してください。
   - モードは「本番環境モード」を選びます。ロケーションは `asia-northeast1`（東京）がおすすめです。
4. **Storage**（任意）を作成します。
   - 新しくバケットを作るには、従量課金の **Blazeプラン** が必要です。
   - Storageがなくてもアプリは動きます。その場合、元のPDFは保存されず、生成したクイズだけが保存されます。

### 2. 設定ファイルの作成

```sh
cp firebase-config.example.js firebase-config.js
```

`firebase-config.js` に次の値を記入します。

- `firebaseConfig`：Firebaseコンソールの「プロジェクトの設定 → マイアプリ」に表示される値
- `GEMINI_API_KEY`：[Google AI Studio](https://aistudio.google.com/apikey) で発行したキー

> ⚠️ 実際の値は、必ず `firebase-config.js` に書いてください。`firebase-config.example.js` に書くと、GitHubに公開されてしまいます。

### 3. セキュリティルールの反映

テストモード（誰でも読み書きできる状態）のままにしないでください。

**コンソールで反映する場合**：Firestore Database の「ルール」タブに `firestore.rules` の内容を貼り付けて、「公開」を押します。Storageを使う場合は、Storageのルールにも `storage.rules` を同じように反映します。

**CLIで反映する場合**：

```sh
npm i -g firebase-tools
firebase login
firebase use --add
firebase deploy --only firestore:rules          # Storageを使わない場合
firebase deploy --only firestore:rules,storage  # Storageを作成した場合
```

### 4. 起動

ES Modulesを使っているため、HTMLファイルを直接開く（`file://`）と動きません。ローカルサーバー経由で開いてください。

```sh
npx serve .                # または python3 -m http.server 8000
```

VS Codeの **Live Server** 拡張機能でも起動できます。

## 設定値（`app.js` 冒頭）

| 定数 | 既定値 | 内容 |
| --- | --- | --- |
| `GEMINI_MODEL` | `gemini-3.5-flash` | 使うGeminiのモデル |
| `MAX_FILE_MB` | `14` | PDFサイズの上限。Base64で送るため、リクエストの上限（約20MB）に収まるよう抑えています |
| `MAX_PAGES` | `10` | PDFページ数の上限 |
| `MAX_QUESTIONS` | `50` | 問題数を指定するときの上限 |
| `COMPREHENSIVE_MAX` | `100` | 「網羅的に」を選んだときの上限 |
| `GEMINI_TIMEOUT_MS` | `180000` | AIの応答を待つ時間（網羅モードではこの2倍） |

## データ設計（Cloud Firestore）

- `quizzes/{quizId}`：`ownerId`, `title`, `sourceFileName`, `storagePath`, `questionCount`, `difficulty`, `type`, `createdAt`, `lastAccuracy`, `lastAttemptAt`
- `quizzes/{quizId}/questions/{questionId}`：`order`, `type`, `question`, `choices`, `correctAnswer`, `explanation`
- `attempts/{attemptId}`：`ownerId`, `quizId`, `score`, `total`, `wrongQuestionIds`, `isFullRun`, `completedAt`
- Storage：`users/{uid}/pdfs/{timestamp}_{ファイル名}.pdf`

`ownerId` は、セキュリティルールで本人かどうかを確かめるために使います。`lastAccuracy` は、一覧に「前回の正答率」を表示するためにクイズ側にも保存しています。

## トラブルシューティング

| 症状 | 原因と対処 |
| --- | --- |
| 「Firebase の設定を読み込めませんでした」 | `firebase-config.js` がありません。セットアップ手順2で作成してください |
| 「匿名ログインに失敗しました」 | Authenticationで「匿名」を有効にしてください |
| `storage/retry-limit-exceeded` などのStorageのエラー | Storageのバケットがまだありません。Storageを作成するか、そのまま使ってください（PDFは保存されず、クイズだけが保存されます） |
| 「クイズを保存しています…」で止まる、または保存に失敗する | Firestore Databaseが作られていません。Realtime Databaseではなく、Firestoreを作成してください |
| `Missing or insufficient permissions` | Firestoreのルールが反映されていません。`firestore.rules` を公開してください |
| AIの生成で404エラーが出る | 指定したGeminiのモデルが提供終了しています。`GEMINI_MODEL` を利用可能なモデルに変えてください |
| 赤字を拾ってくれない | 白黒でスキャンすると、赤字を見分けられません。カラーでスキャンしてください |

## セキュリティ・利用上の注意

- Gemini APIキーは、ブラウザからは見える状態です。個人利用であっても、Google Cloudコンソールでキーに **HTTPリファラー制限** を掛けてください。一般公開する場合は、Cloud Functions経由で呼び出す構成に移行してください。
- 市販の参考書・問題集のPDFや、そこから生成したクイズは、私的利用の範囲にとどめてください。第三者に公開・共有しないでください。
- ゲスト（匿名）のデータは、その端末のブラウザにだけ紐づきます。ブラウザのデータを消すとアクセスできなくなるので、続けて使う場合はGoogleログインで連携してください。
