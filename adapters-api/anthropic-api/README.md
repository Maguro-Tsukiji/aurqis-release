# Anthropic API adapter (AURQIS)

APIキー型アダプター。Anthropic API（Messages）に HTTPS で直接つなぎ、ストリーミングで返答
する。ツール実行・ファイル編集はしない（canEdit / canPlan は false）。

- 認証: 環境変数 `ANTHROPIC_API_KEY`。キーは保存・ログ出力しない。
- モデル一覧は起動時に `/v1/models` から取得してキャッシュし、取れない
  場合は同梱のフォールバック一覧を使う。
- セッションの会話履歴はアダプター側に保持し、状態フォルダ
  （`%LOCALAPPDATA%\aurqis2\adapters\anthropic-api`）に保存する。
- 状態: 作成済み・未登録（本体への組み込みはまだ行わない）。
  登録時はこのフォルダを `adapters/` へ移す。
