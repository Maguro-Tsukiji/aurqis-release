# OpenAI API adapter (AURQIS)

APIキー型アダプター。OpenAI API（Chat Completions）に HTTPS で直接つなぎ、ストリーミングで
返答する。ツール実行・ファイル編集はしない（canEdit / canPlan は false）。

- 認証: 環境変数 `OPENAI_API_KEY`。キーは保存・ログ出力しない。
- モデル一覧は起動時に `/v1/models` から取得してキャッシュし、取れない
  場合は同梱のフォールバック一覧を使う。
- セッションの会話履歴はアダプター側に保持し、状態フォルダ
  （`%LOCALAPPDATA%\aurqis2\adapters\openai-api`）に保存する。
- 状態: 作成済み・未登録（本体への組み込みはまだ行わない）。
  登録時はこのフォルダを `adapters/` へ移す。
