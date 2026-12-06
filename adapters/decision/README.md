# 意思決定アダプター（decision adapters）

通知の一次判定などを担う「判定役」を、エージェントと同じパッケージ形式で差し替え可能にするための仕組み。

## パッケージ形式

1パッケージ = 1フォルダ。中に `decision-adapter.json` を置く。

```json
{
  "id": "jev",
  "kind": "decision",
  "name": "Jev (TypeSafe AI)",
  "version": "1.0.0",
  "protocol": "system-one",
  "transport": {
    "type": "http",
    "url": "https://api.typesafe.ai/v1/systemone",
    "model": "jev-latest",
    "auth": "bearer"
  },
  "credentials": [
    { "key": "apiKey", "label": "TypeSafe APIキー", "secret": true }
  ]
}
```

- `kind` は `"decision"`。エージェント側のパッケージ化（別途設計）でも同じ封筒を使い、`kind` で区別する。
- `protocol` は `"system-one"`（state と名前つき質問を渡すと、質問ごとの確率が返る形式）。Jev と Cloudflare Clef がこの形式で互換。
- `transport.type` は当面 `"http"` のみ。`url` には資格情報のキー名を `{accountId}` のように埋め込める（呼び出し時に設定値で置換する）。
- `transport.auth` が `"bearer"` のとき、資格情報の `apiKey` を Bearer トークンとして送る。
- `credentials` は設定画面の入力欄を生成するための宣言。`secret: true` の欄は伏せ字入力になる。値はこの PC 内にのみ保存される。

## 置き場所と優先順位

- 同梱パッケージ：このフォルダ（`adapters/decision/<id>/`）
- 追加インストール：アプリデータの `decision-adapters/<id>/`（同じ id があればこちらが優先）

ホストは両方を走査して一覧を返す（`list_decision_adapters`）。壊れたマニフェストは黙って読み飛ばす。

## 同梱パッケージ

- `jev` — TypeSafe AI の Jev（jev-latest）
- `clef-flash` — Cloudflare Workers AI の Clef-flash（System One 互換、高速な方）
