# 外部アダプター

このディレクトリには、ホストと別のプロセスで動く外部アダプターを配置します。接続時の申告、セッション操作、イベント形式は [アダプター仕様 v1](../docs/aurqis2-adapter-protocol-v1.md) を参照してください。

## アダプターパッケージ

アダプターは「1フォルダ = 1パッケージ」で配れる形に統一する。フォルダ直下のマニフェストが封筒で、`kind` で種類を区別する。

| kind | マニフェスト | 置き場所（同梱） | 追加インストール先 |
|---|---|---|---|
| `agent` | `agent-adapter.json` | `adapters/<フォルダ>/` | アプリデータの `agent-adapters/<フォルダ>/` |
| `decision` | `decision-adapter.json` | `adapters/decision/<フォルダ>/` | アプリデータの `decision-adapters/<フォルダ>/` |

同じ id が両方にある場合は、追加インストール側が優先される。壊れたマニフェストは黙って読み飛ばす。

## エージェントパッケージ（kind: "agent"）

```json
{
  "id": "claude-code",
  "kind": "agent",
  "name": "Claude Code (PC)",
  "version": "1.0.0",
  "protocol": "aurqis2-adapter/1",
  "entry": { "command": "node", "args": ["src/main.mjs"] }
}
```

- `entry.args` の相対パスはパッケージのフォルダから解決する。プロセスの作業フォルダは従来どおりプロジェクトルート。
- `requiresHostFeature: "muse-bridge"` を付けると、そのホスト機能が有効なときだけ登録される（muse のキューブリッジ用）。
- 能力やモデルはマニフェストには書かない。起動後の describe が正。
- dot は起動引数がモード設定から計算され fail-closed が要るため、当面はホスト直書きのまま（パッケージ化の対象外）。
- 同梱の claude-code／codex／muse にはホスト側にフォールバック定義があり、マニフェストが壊れてもエージェントは消えない。

意思決定パッケージの形式は `decision/README.md` を参照。

