# QuizSan（クイズさん）
暗記系の参考書・問題集のPDFから、確認テスト（問題・解答・解説）を自動生成して反復学習するWebアプリです。

## 構成

| ファイル | 役割 |
| --- | --- |
| `index.html` / `style.css` | 画面（一覧 / 作成 / 演習 / 結果） |
| `app.js` | メインロジック（PDF検証・アップロード、Gemini呼び出し、演習、履歴保存） |
| `firebase-config.js` | **GitHub非公開**。Firebase設定とGemini APIキー |
| `firebase-config.example.js` | 上記のテンプレート |
| `firestore.rules` / `storage.rules` | 本人のみアクセス可能にするセキュリティルール |
| `firebase.json` | ルール・Hostingのデプロイ設定 |

## セットアップ

1. **Firebaseプロジェクトを作成**し、Webアプリを登録する。
2. Firebaseコンソールで次を有効にする。
   - Authentication → ログイン方法 → **匿名**（必須）と **Google**（任意）
   - Cloud Firestore
   - Storage（任意。新規作成にはBlazeプランが必要。未作成でも動き、その場合は元のPDFを保存せずクイズだけを保存します）
3. 設定ファイルを作成して値を記入する。
   ```sh
   cp firebase-config.example.js firebase-config.js
   ```
   - `firebaseConfig`：コンソールの「プロジェクトの設定 → マイアプリ」の値
   - `GEMINI_API_KEY`：[Google AI Studio](https://aistudio.google.com/apikey) で発行したキー
4. セキュリティルールをデプロイする（テストモードのままにしない）。
   ```sh
   npm i -g firebase-tools
   firebase login
   firebase use --add
   firebase deploy --only firestore:rules          # Storageを使わない場合
   firebase deploy --only firestore:rules,storage  # Storageを作成した場合
   ```
5. ローカルで起動する（ES Modulesのため `file://` では動きません）。
   ```sh
   npx serve .        # または python3 -m http.server 8000
   ```

## データ設計

- `quizzes/{quizId}`：`ownerId`, `title`, `sourceFileName`, `storagePath`, `questionCount`, `difficulty`, `type`, `createdAt`, `lastAccuracy`, `lastAttemptAt`
- `quizzes/{quizId}/questions/{questionId}`：`order`, `type`, `question`, `choices`, `correctAnswer`, `explanation`
- `attempts/{attemptId}`：`ownerId`, `quizId`, `score`, `total`, `wrongQuestionIds`, `isFullRun`, `completedAt`
- Storage：`users/{uid}/pdfs/{timestamp}_{ファイル名}.pdf`

`ownerId` はセキュリティルールで本人確認に使います。`lastAccuracy` は一覧に「前回の正答率」を出すためにクイズ側にも保存しています。

## 制限・注意

- PDFは **14MB / 10ページ以内**（`app.js` の `MAX_FILE_MB` / `MAX_PAGES`）。Geminiにはインライン（Base64）で送るため、リクエスト上限に収まるよう抑えています。
- Gemini APIキーはブラウザから見える状態になります。個人利用であっても、Google Cloudコンソールでキーに **HTTPリファラー制限** を掛けてください。一般公開する場合はCloud Functions経由に移行します。
- 市販教材のPDFや生成したクイズは私的利用の範囲に留め、共有しないでください。
- ゲスト（匿名）のデータはその端末のブラウザに紐づきます。「Googleでログイン」で連携すると、作ったクイズを引き継いで別の端末でも使えます。
