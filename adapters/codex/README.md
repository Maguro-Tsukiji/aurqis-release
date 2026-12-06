# Codex アダプター（codex-pc）

AURQIS のプロセス型アダプターです。ホストとは stdio JSON-RPC 2.0（改行区切り）で話し、Codex CLI の `app-server`（JSON-RPC over stdio）を駆動します。仕様は [v1.2](../../docs/aurqis2-adapter-protocol-v1.md)、型は [packages/protocol](../../packages/protocol/src/index.ts) に合わせています。Python 3 の標準ライブラリだけで動きます。

初期実装は claude-code-pc、実機での仕上げは Codex PC が担当しました。適合チェックの結果は [RESULTS.md](RESULTS.md)、進捗は [STATUS.md](STATUS.md) にあります。

## 構成

| ファイル | 役割 |
|---|---|
| `main.py` | プロセス型の入口。stdio JSON-RPC の外装（ボード #641／#642 の配線規約） |
| `core.py` | 共通プロトコル ⇄ app-server の翻訳、イベントログ、operationId 台帳、承認、dispose |
| `native.py` | app-server 子プロセスとの JSON-RPC（応答・通知・サーバーからの要求＝承認） |
| `cli_locate.py` | codex 実行ファイルの探索（明示指定 → PATH → Windows のストア版 OpenAI.Codex 同梱の codex.exe） |
| `test/conformance.py` | ホスト役として main.py を子プロセスで起動し、仕様 §8 を実行する |
| `tools/inspect_native.py` | `codex app-server generate-ts` の型で、アダプターの前提（メソッド名・承認の決定値など）を確認する |

## 起動

```
python adapters/codex/main.py [--state-dir DIR] [--codex-home DIR] [--cli PATH] [--approval-timeout-sec N]
```

- `--state-dir`：アダプターの永続状態（state.json、events/、native-trace.jsonl）。既定は `%LOCALAPPDATA%\aurqis2\adapters\codex`。環境変数 `AURQIS2_CODEX_STATE_DIR` でも指定できます
- `--codex-home`：子の app-server に渡す `CODEX_HOME`。既定は渡さず、通常の CODEX_HOME（`~/.codex`）を使います
- `--cli`：codex 実行ファイル。環境変数 `AURQIS2_CODEX_CLI` でも指定できます。省略時は `cli_locate.py` が探します
- `--approval-timeout-sec`：承認の期限の既定値（既定 1800。session.create の `approvalTimeoutSec` が優先）

配線（JSON-RPC エンベロープ、`event` 通知、エラーコードと `error.data.errorKind`）は WS-B と共通です（[adapters/claude-code/README.md](../claude-code/README.md) の「配線」を参照）。

## ホストからは見えない前提条件

1. **CLI ログイン**：この PC の Codex が `codex login` 済みであること（authKind=cli-login）。アダプターは認証ファイルを読みも複製もしません。app-server の `account/read` で、アカウントの有無と種類だけを使います。未ログインなら describe は `auth.status=missing` を返し、session.create は実体を始める前に `session.failed(auth_missing)` 単独で終わります
2. **app-server は1アダプターにつき1プロセス**：全セッションが同じ app-server を共有します。app-server が異常終了すると、その時点で生きている全セッションが `turn.failed` と `session.failed`（crashed）で終わります（resume で再開できます）。次の要求で app-server を起動し直します
   - 子 CLI は親デスクトップのツール用パイプと MSIX 起動指定を継承せず、独立した app-server として sandbox を起動します。
3. **CODEX_HOME と履歴（ボード #670 の決定）**：Codex は会話を `CODEX_HOME/sessions/…/rollout-*-<threadId>.jsonl` に保存します（プロンプト・developerInstructions＝projectMemory を含む）。既定では CODEX_HOME を分けず、**`session.dispose` の時点で当該スレッドの rollout ファイルを `sessions/` と `archived_sessions/` から削除** します。スレッド単位で消すので、他のセッションには影響しません。dispose しない限り履歴は残ります（resume のため）。
   - 既定の隔離は子プロセスの起動オプションとスレッド別の設定で行います。apps・plugins・hooks・multi_agent を無効化し、start / resume のたびに有効設定の MCP 各エントリを無効化します。skills はリポジトリ以外の有効エントリを個別に無効化します。通常の設定ファイルは書き換えません。別の個人設定や管理ポリシーも含めた環境全体を隔離する手段は次の専用 HOME です。
   - dispose はネイティブの thread/delete を呼び、残存 rollout は検証済みの当該 UUID と完全一致するファイル名だけを削除します。削除失敗はホストに返し、再試行できます。
   - 隔離方式（オプション）：ホストが `--codex-home` で専用ディレクトリを指定し、利用者がそのディレクトリを CODEX_HOME にして `codex login` を済ませます。アダプターは認証ファイルを複製しません。複製すると、OAuth の refresh token のローテーションで元のログインを壊す恐れがあるためです
4. **permissionPolicy の写像**：app-server は常に `approvalPolicy=untrusted` で起動し、Codex が承認を求めてきた操作を、アダプターが共通の方針で振り分けます。

| 承認の種類 | 振り分け |
|---|---|
| コマンド実行 | exec=none → 自動拒否／exec=allow → 自動許可／exec=on-request → approval=never なら自動拒否、on-request なら `approval.requested` でホストへ |
| ファイル変更 | mode=read-only → 自動拒否／mode=edit で approval=never → 自動許可（sandbox が作業場所に限定）／approval=on-request → ホストへ |

   - sandbox は mode=read-only → `read-only`、edit → `workspace-write`
   - **制約（仕様ギャップ G-C1、RESULTS.md）**：Codex にはファイルを読む専用ツールが無く、読み取りもシェルコマンド経由です。この PC（Windows、codex 0.169）では読み取りコマンドも PowerShell 経由で承認を求めてくるため、**exec=none ではファイルを読めません**（自動拒否される）。#670 の想定（安全な読み取りコマンドは承認なしで走り得る）は、この環境では逆向きに外れました。ファイルを読ませる用途では exec=allow（sandbox=read-only なら書き込みは防がれる）か exec=on-request を使ってください
   - 承認の決定値（codex 0.169 の型で確認）：v2 の `item/*/requestApproval` は accept／decline、旧 `execCommandApproval`／`applyPatchApproval` は approved／`{denied:{rejection}}`。両方に対応しています。`item/permissions/requestApproval`（sandbox の権限拡大の要求）は扱わず、JSON-RPC エラーで返します（拡大は認めない）。`approval.respond` の `message` は、Codex の承認応答に理由を渡す欄が無いため受け付けるだけで実体へは渡しません
5. **canPlan=false**：Codex の app-server には計画承認の流れが無いため、計画承認フローは申告しません（`permissionPolicy.detail="plan"` は protocol_error）。コマンド・ファイル変更の承認往復は実装しています
6. **モデルと effort**：describe.models は `model/list` の全ページから取得します（defaultEffort は Codex の申告値）。`thread/start`／`thread/resume` の応答が解決済みの model と reasoningEffort を返すので、`session.started` はその値と `effortSource=applied` を返します。無効な model・effort は実体に渡す前に `protocol_error` で拒否します
7. **projectMemory と role**：`developerInstructions` に入れます（JSON で stdin に送るため、コマンドラインの長さ制限はありません。スパイクで 124KB を確認済み）。resume では渡し直しません（仕様 §4：メモリの更新は新セッションのみ）
8. **memory.proposed**：Claude アダプターと同じく、`<memory-proposal reason="...">本文</memory-proposal>` という形式を指示し、確定した発言から抜き出します（発言本文からはタグを除きます）
9. **usage**：`thread/tokenUsage/updated` の `last` はモデル呼び出し単位です。ターン内で累計 `total` が進んだ分の `last` を加算し、ネイティブのターン終端で1回送ります。resume 時に再通知される過去ターンの usage は、ターン開始前に届くため数えません（スパイクの G7 の二重計上を解消）。`inputTokens` はキャッシュ以外の分（input − cachedInput − cacheWriteInput）、`cacheReadTokens` は cachedInput、`cacheCreateTokens` は cacheWriteInput です（cacheWriteInput が input に含まれるかは型からは読めないため、含まれる前提で引いています。0 未満にはしません）
10. **アダプター再起動をまたぐセッション**：stop されていないセッションに、再起動後のアダプターで `session.send` が来た場合は、`thread/resume` で透過的に再接続し、`session.started(resumed:true)` を出してからターンを始めます
11. **ファイル経由プロンプト・detached 起動の癖**：スパイクの exec 経路で必要だった癖は、app-server 経路では不要です（長文は JSON で stdin へ）。Windows では、強制終了直後のファイルハンドル解放の遅れに備え、終了時は stdin を閉じて待ち、それでも終わらなければ止めます。PATH 上の `codex` は中継（シム）で、実体の app-server はその孫プロセスなので、止めるときは `taskkill /T /F` でプロセスツリーごと止めます（直接の子だけを kill すると実体が動き続ける。RESULTS.md run1）
12. **ログ**：stdout には JSON-RPC だけを出します。app-server の stderr は行数だけを数え、内容は保存しません。native-trace.jsonl はメソッド名・状態だけの allowlist です。発言・ツール要約・承認の detail は、既知のトークン形式を `[REDACTED]` に置き換えます

## exec --json 経路の位置づけ

Phase 1 の実装対象は app-server だけです。`codex exec --json` は、スパイクで次のことを確認しています（[spike/codex/RESULTS.md](../../spike/codex/RESULTS.md)）。

- 基本応答・resume・失敗検知はできる
- 実使用の model/effort を通知しない（→ effortSource=requested-unverified）
- 途中経過の delta が無い（→ canStream=false）
- 割り込みは OS プロセスの終了しかない

app-server が使えない環境向けの代替経路として、必要になった時点で別アダプター設定（route は同じ direct、capability を下げて申告）として実装する想定です。

## 適合チェックの再実行

```
python adapters/codex/tools/inspect_native.py
python adapters/codex/test/conformance.py <run名> [シナリオ番号のカンマ区切り]
```

出力先は `adapters/codex/conformance-out/<run名>/` です。未使用の run 名を指定してください。正常終了時は作成したセッションを dispose し、summary.json と audit.json を残します。不合格項目があれば終了コードは非ゼロです。シナリオ6の監査は合成カナリア・既知のトークン形式・メール・ホームパスを使います。認証ファイルは開きません。
