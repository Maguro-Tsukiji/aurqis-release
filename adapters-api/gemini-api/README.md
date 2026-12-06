# Gemini API adapter (AURQIS)

APIキー型アダプター。Google Gemini API（AI Studio）に HTTPS で直接つなぎ、
ストリーミングで返答する。自前のツールは持たず、ホストが共通ツールを
渡したセッションでは `tool.requested` / `tool.respond` 経由でそれを使う
（仕様 v1.7、capability `hostTools: true`、canPlan は false）。

- 認証: 環境変数 `GEMINI_API_KEY`。キーは保存・ログ出力しない。
  describe の auth はキーの有無だけを返す。
- モデル一覧は起動時に `/v1beta/models` から取得してキャッシュし、
  取れない場合は同梱のフォールバック一覧を使う。
- セッションの会話履歴はアダプター側に保持し、状態フォルダ
  （`%LOCALAPPDATA%\aurqis2\adapters\gemini-api`）に保存する。
- 状態: 作成済み・未登録（本体への組み込みはまだ行わない）。
  登録時はこのフォルダを `adapters/` へ移す。
