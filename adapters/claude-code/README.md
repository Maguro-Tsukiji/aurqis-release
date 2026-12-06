# Claude Code アダプター（claude-code-pc）

AURQIS のプロセス型アダプターです。ホストとは stdio JSON-RPC 2.0（改行区切り）で話し、Claude Code CLI（`claude -p`、stream-json 双方向）を駆動します。仕様は [v1.2](../../docs/aurqis2-adapter-protocol-v1.md)、型は [packages/protocol](../../packages/protocol/src/index.ts) に合わせています。Node.js だけで動き、外部依存はありません。

適合チェックの結果は [RESULTS.md](RESULTS.md) にあります。

## 構成

| ファイル | 役割 |
|---|---|
| `src/main.mjs` | プロセス型の入口。stdio JSON-RPC の外装（ボード #641／#642 の配線規約） |
| `src/core.mjs` | 共通プロトコル ⇄ stream-json の翻訳、イベントログ、operationId 台帳、承認、dispose |
| `test/conformance.mjs` | ホスト役として main.mjs を子プロセスで起動し、仕様 §8 のシナリオ1〜9を実行する |

## 起動

```
node adapters/claude-code/src/main.mjs [--state-dir DIR] [--config-dir DIR] [--cli PATH] [--approval-timeout-sec N]
```

- `--state-dir`：アダプターの永続状態を置く場所（state.json、events/<sessionId>.jsonl、native-trace.jsonl）。既定は `%LOCALAPPDATA%\aurqis2\adapters\claude-code`。環境変数 `AURQIS2_CLAUDE_STATE_DIR` でも指定できます
- `--config-dir`：子の claude に渡す `CLAUDE_CONFIG_DIR`。既定は渡さず、利用者の通常の設定ディレクトリを使います（下の「履歴の扱い」を参照）
- `--cli`：claude 実行ファイル（既定 `claude`）
- `--approval-timeout-sec`：承認の期限の既定値（既定 1800。session.create の `approvalTimeoutSec` が優先）

## 配線（WS-A／WS-B／WS-C 共通、ボード #641・#642 で確定）

- 1行1メッセージの JSON-RPC 2.0。全メッセージのエンベロープ最上位に `protocolVersion: "1"` を置きます
- ホスト → アダプター：仕様 §4 のメソッド名をそのまま、id つきリクエストで送ります
- アダプター → ホスト（イベント）：id なし通知 `{"method":"event","params":<§6 のイベント>}`
- 同期エラー：`error.code` は -32000（アダプターのエラー）／-32601（未知メソッド）／-32602（引数不正）／-32700（JSON 解析不能）／-32603（内部エラー）。`error.data.errorKind` に §7 の安定コードを入れます
- stdin が閉じたら、子プロセスを片付けて終了します。セッションの状態はディスクに残るので、次に起動したアダプターから replay／resume できます

## ホストからは見えない前提条件

1. **CLI ログイン**：この PC の Claude Code が `claude` でログイン済みであること（authKind=cli-login）。アダプターは認証情報を読みも複製もしません。`claude auth status` からは loggedIn と authMethod だけを使います（email・org は破棄）。未ログインなら describe は `auth.status=missing` を返し、セッションは `turn.failed` と `session.failed`（auth_missing）で終わります
2. **承認は `--permission-prompt-tool stdio` が必須**：`claude -p` は、このフラグが無いと許可が必要な操作を黙って自動拒否し、ホストには何も見えません。`permissionPolicy.approval = "on-request"` と plan モードでは、必ずこのフラグを付けて起動します（canPlan=true の条件、仕様 §5）
3. **履歴の扱い（ボード #642 の決定）**：Claude Code は会話の全文を `<設定ディレクトリ>/projects/<cwd 由来の名前>/<セッションUUID>.jsonl` に保存します。プロンプト・projectMemory・ツールの入出力も含まれます。既定では設定ディレクトリを分けません（分けるとログイン情報も見えなくなり、認証ファイルの複製が要るためです）。代わりに **`session.dispose` の時点で削除** します。
   - 既定（利用者の通常の設定ディレクトリ）では、**セッション UUID で特定できるものだけ** を削除します：`projects/*/<UUID>.jsonl` と付随ディレクトリ、`file-history/<UUID>`、`todos/<UUID>*`、このセッションが書いた計画の下書き（`plans/*.md`、下記）。削除後に空になった cwd 単位のフォルダも消します
   - **`claude purge -y <cwd>` は既定では実行しません**（レビュー #696 P1）。purge は cwd 単位で、同じ cwd にある利用者自身の CLI セッションの履歴まで消してしまうためです（アダプターの台帳からは見えない）。そのため cwd 単位の残り（`~/.claude.json` の項目など）は既定では残ります
   - `--config-dir` で専用ディレクトリを渡した場合に限り、同じ cwd を使う未破棄のセッションが他に無ければ purge も実行します。**`--config-dir` のディレクトリは、このアダプター専用であることがホストとの約束** です
   - ホストが dispose を送らない限り、stop したセッションの履歴は残ります（resume のため）。仕様 §4.2 の時点（worktree 削除の前など）で必ず dispose してください
   - 隔離方式（オプション）：`--config-dir` に専用ディレクトリを渡すと、履歴はそこに閉じます。ただしそのディレクトリでも `claude` のログインが必要です（認証ファイルの用意は利用者の操作です。アダプターは複製しません）
   - **計画の下書き**：plan モードの CLI は、承認前でも計画の下書きを `<設定ディレクトリ>/plans/*.md` に承認なしで書きます（作業場所への書き込みではない）。アダプターはこれを changedFiles に含めず（ホームのパスを出さないためでもある）、tool.activity の summary を「Write plan draft」にし、dispose で削除します
4. **設定の持ち込み（仕様 §9 の標準、G-B1 で決定）**：子の claude は `--safe-mode --setting-sources project,local --strict-mcp-config --no-chrome` で起動します。利用者の CLAUDE.md・skills・hooks・カスタム agents／コマンド・インストール済みプラグイン・MCP を切ります（CLI 組み込みの `cc-plugin-*` は safe-mode でも残ります）。`--safe-mode` は作業場所（worktree）の CLAUDE.md も切るため、アダプターが `<cwd>/CLAUDE.md` と `<cwd>/.claude/CLAUDE.md` を読んで `--append-system-prompt` で渡します（上限 20,000 字）。確認は適合チェックのシナリオ2（RESULTS.md）
5. **モデルと effort**：describe.models は、CLI の stream-json `initialize` 制御要求から取得します（モデル呼び出しは発生しません）。この確認用の起動も、セッションと同じ隔離フラグ（`--safe-mode` ほか）で行います（レビュー #696 P2）。effort の実使用値は CLI が通知しないため、`session.started.effort` は要求値（未指定なら `"default"`）、`effortSource` は常に `requested-unverified` です。無効な model・effort は、CLI に渡す前に `protocol_error` で拒否します（CLI は無効な effort を黙って既定値に読み替えるため）
6. **projectMemory**：`--append-system-prompt` で渡します。24,000 字を超える場合は、Windows のコマンドライン長の上限を避けるため、最初のユーザーメッセージの先頭に同梱します。resume では CLI が元の system prompt を復元するため、**メモリの更新は新しいセッションでのみ有効** です（仕様 §4 のとおり）
7. **memory.proposed**：Claude には専用の仕組みが無いため、system prompt で `<memory-proposal reason="...">本文</memory-proposal>` という形式を指示し、確定した発言から抜き出してイベントにします（発言本文からはタグを除きます）。途中経過の message.delta にはタグがそのまま流れることがあります
8. **permissionPolicy の写像**：

| policy | --tools | --permission-mode | その他 |
|---|---|---|---|
| mode=read-only | Read, Glob, Grep | approval=never → dontAsk / on-request → default | |
| mode=edit | ＋Edit, Write | approval=never → acceptEdits / on-request → default | |
| exec=on-request / allow | ＋Bash（Windows では＋PowerShell） | 上と同じ | allow なら `--allowedTools` で承認なしにする |
| detail="plan" | 上と同じ＋ExitPlanMode | plan | ExitPlanMode が `approval.requested(kind=plan, detail=計画本文)` になる。ExitPlanMode を --tools に入れないと、計画承認なしで書き込みが走る（RESULTS run1）。承認前・拒否・期限切れでは作業場所に書き込まれないことを確認済み（run9／run10） |

9. **サブエージェント**：ツール集合に Task／Agent を含めないので、サブエージェントは起動しません。サブエージェント由来の stream 行（parent_tool_use_id つき）は転送しません
10. **ログ**：アダプターの stdout には JSON-RPC だけを出します。stderr には内部エラーの短文だけを出し、本文・認証情報は出しません。native-trace.jsonl は allowlist 方式で、構造だけを記録します（本文・ID・アカウント情報は含みません）。発言・ツール要約・承認の detail は、既知のトークン形式を `[REDACTED]` に置き換えます

## 適合チェックの再実行

```
node adapters/claude-code/test/conformance.mjs <run名> [シナリオ番号のカンマ区切り]
```

出力先は `adapters/claude-code/conformance-out/<run名>/` です。実行の最後に全セッションを dispose するので、実行した分の Claude 側の履歴は残りません。実行では本物の claude を十数回起動します（既定モデル。シナリオ1だけ haiku を使います）。

## 制約

- **コマンド実行は閉じ込められない（レビュー #696 要検証2）**：exec=allow のとき、または exec=on-request で許可したコマンドは、利用者の権限でそのまま動きます。作業場所（cwd）の外のファイルへの読み書きも、ネットワークへのアクセスも、このアダプターの層では防げません。Claude Code 側の制限は、ファイル系ツール（Read/Edit/Write）とツール集合の絞り込みだけで、シェルの中身には及びません。describe は拡張欄 `limits.execConfinement: "none"` でこれを申告します（仕様 v1.3 への追加案。現行 v1.2 の型には無い欄です）。扱いの案は RESULTS.md を参照してください

- 承認の保留はプロセス内のタイマーで管理するため、アダプタープロセスが終了すると保留中の承認は失われます（実体側の claude も同時に終了します）
- 受理直後のクラッシュは at-least-once ＋ 冪等台帳で吸収し、exactly-once は保証しません（仕様 §4）
- replay の保持期限は設けていません（dispose まで保持）。そのため describe の limits に eventRetentionSec は申告しません
