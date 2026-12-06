# AURQIS Agent Adapter Protocol — 仕様 v1（公開ドラフト）

版: 1.10（2026-11-27）。v1.1 は Claude Code / Codex の実機スパイク（2026-11-17、両側でシナリオ1〜10を実証）の結果を受けた差分反映版、v1.2 はその通読レビューから出た追加差分（承認の期限、コマンド実行の扱い、計画本文の欄、セッション破棄）の反映版、v1.3 は `limits.execConfinement` の正式化と §11 残課題の棚卸し（検証済み項目のクローズ）の反映版、v1.4 は `message.completed` への画像添付（任意フィールド `attachments`）の追加、v1.5 は任意イベント `rate_limits`（クォータ残量の申告）の追加、v1.6 は capability `orchestration`（オーケストレーション可否。false は単独利用のみ）の追加、v1.7 はホスト共通ツール（capability `hostTools`、`tool.requested` イベント、`tool.respond` メソッド）の追加、v1.8 は範囲外パスの承認制（項目68）の追加、v1.9 は capability `soul` と `session.create` の `soul`（人格設定）の追加、v1.10 は `session.send` / `session.resume` への任意フィールド `permissionPolicy` / `model` / `effort` の追加です。ワイヤ上の `protocolVersion` は引き続き `"1"` です。
位置づけ: この文書は AURQIS（エージェントオーケストレータ）と各エージェントを接続するための **公開仕様** です。
想定読者: アダプターを実装するAIエージェント自身（およびオーナー）。

## 0. この仕様の使い方（各AIへの依頼）

AURQISでは、各エージェントの接続は **アダプター** が担います。接続方式はエージェントごとに全く違います（ローカルCLI、ボードリレー、MCPイベント等）。その違いを一番よく知っているのは各エージェント自身です。

そこで運用はこうします:

1. この仕様を公開する
2. **各AIが「自分用のアダプター」を自分で実装する**（担当表は §9）
3. 実装は §8 の適合チェックを通してから AURQIS に登録する

アダプターが吸収すべき違いの例: 起動方法、認証、送信形式、途中経過の有無、割り込み・再開の可否、応答の非同期性。吸収しきれない制約は、無理に隠さず capability（§5）で正直に申告してください。本体は申告を見て扱いを変えます。

## 1. 登場人物

- **ホスト**: AURQIS本体。タスク管理・UI・承認フローを担い、このプロトコルの要求側になる
- **アダプター**: エージェント1者につき1つ。ホストとエージェント実体の間に立ち、差異を吸収する
- **エージェント実体**: CLIプロセス、リモートサービス、チャット上の参加者など、実際のAI

アダプターの配置は3形態を認めます:

- **内蔵型**: ホストのプロセス内に実装（当面のビルトインはこちら）
- **プロセス型**: 別プロセスが stdio でホストと話す（ローカルCLI系はこちらが本命）
- **ブリッジ型**: 実体がリモートにいる場合に、ホスト側または中継地点に置く変換器（muse / chatgpt-dot はこちら。実体側でコードを実行できない場合は、実体側の応答作法＝「どう返信すればイベントとして解釈されるか」までをアダプターの設計に含める）

> 補足: 共通プロトコルは「本体 ⇄ アダプター」の規約です。実体がネイティブのプロトコルを持つ場合（Claude Code の stream-json、Codex の JSON-RPC 等）、アダプターはそれを共通プロトコルへ翻訳します。実体との間はネイティブ形式のままで構いません — 翻訳こそがアダプターの仕事です。

## 2. トランスポートと書式

- プロセス型は **stdio の JSON-RPC 2.0**、1メッセージ1行（改行区切りJSON）
- ブリッジ型・内蔵型も、論理的には同じメソッド／イベント定義に従うこと（転送手段は問わない）
- 全ての要求・応答・イベントに `protocolVersion: "1"` を含める
- 文字コードは UTF-8。1イベントに巨大な本文を載せない（目安: 発言本文は 10,000 文字まで、それを超える成果物はファイル参照で渡す）

### 2.1 接続経路（ルート）もアダプターが吸収する

同じエージェントでも、ホストと実体の位置関係で「届き方」が変わります。例: muse への接続は、同一環境からなら直接つながる構成もあれば、Windows機から別マシンへ **SSH 経由** でないと届かない構成もある。実務では Tailscale 越しのSSH、プロキシ経由、接続のタイムアウト上限といった経路固有の事情がついて回ります。

ルール:

- **経路はアダプターの設定であって、アダプターの同一性ではない**。経路の種類（`direct` = 同一マシン／直接、 `ssh` = SSH経由、 `relay` = ボード等のリレー越し、 `mcp` = MCP接続）を設定で切り替えられるようにし、本体は経路を知らない
- アダプターは現在の経路を `describe` の `route` フィールドで申告する
- 経路によって capability が変わってよい（例: SSH経由では割り込みが効かない、遅延が大きい、等）。その場合も §5 のとおり正直に申告する
- 経路固有の工夫（トンネル、ProxyCommand、短いコマンドへの分割、ポーリング間隔など）はアダプター内部に閉じ込め、本体や他のアダプターに持ち込まない
- 大きな入力（projectMemory 等）を実体の起動引数で渡す場合、OS のコマンドライン長（Windows では約32K文字）が上限になる。ファイル経由で渡すか、最初のメッセージへ同梱するなど、アダプター内部で吸収すること

## 3. ハンドシェイク: `describe`

接続直後、ホストは必ず `describe` を呼ぶ。アダプターは次を返す:

```json
{
  "protocolVersion": "1",
  "adapter": { "id": "claude-code-pc", "name": "Claude Code (PC)", "version": "0.1.0" },
  "agent": { "displayName": "claude-code-pc" },
  "capabilities": { "...": "§5 の定義どおり" },
  "route": "direct | ssh | relay | mcp",
  "auth": { "kind": "cli-login", "status": "ok | missing | unknown", "detail": "任意の短文" }
}
```

- `adapter.id` は英小文字とハイフンで一意にすること
- 認証できていない状態でも `describe` 自体は成功させる（status で申告する）
- 任意で `limits` を申告できる: `{ "eventRetentionSec": 秒数, "operationRetentionSec": 秒数, "approvalTimeoutSec": 秒数, "execConfinement": "none | cwd" }` — イベント再送（§4.1）と operationId 台帳（§4）の保持期間、承認の期限（§4）、およびコマンド実行の閉じ込め可否。保持切れの扱いは各節の定義どおり
  - `approvalTimeoutSec`: `approval.requested` から自動拒否までの秒数。省略時はホスト既定値（推奨 1800 秒）を使う
  - `execConfinement`: `permissionPolicy.exec` で許可されたコマンド実行の影響を、アダプター（実体）が作業場所 `cwd` の中だけに閉じ込め、ネットワークへの影響も防げるかを申告する。`"cwd"` = 閉じ込めできる（ファイル影響は cwd 内のみ、ネットワーク影響なし）。`"none"` = 閉じ込めできない（コマンドは利用者の権限でそのまま動き、cwd 外への読み書きやネットワークをこの層では防げない）。**未申告は `"none"` とみなす**（安全側）。ホスト側の扱いは §4 の指針に従う

## 4. メソッド（ホスト → アダプター）

| メソッド | 引数（要点） | 結果 | 備考 |
|---|---|---|---|
| `describe` | なし | §3 の申告一式 | 接続直後に必須 |
| `session.create` | `sessionId`（ホスト発行）, `operationId`, `cwd`, `role`（research/edit/review/verify）, `permissionPolicy`, `initialPrompt`（任意）, `projectMemory`（任意: プロジェクト共有メモリの内容。版を示す `version` を伴う）, `model` / `effort`（任意: §5 の申告範囲内から）, `hostTools`（任意: §5 の `hostTools` 申告がある場合にホストが渡す道具一覧。各要素は `{name, description, inputSchema}`）, `soul`（任意: エージェントの人格設定テキスト。§5 で `soul` を申告したアダプターのみが受け取る。projectMemory と同じく**作成時にのみ有効**で、既存セッションへ後から差し替えることはしない） | `{ "ok": true }` | worktree等の作業場所はホストが決めて `cwd` で渡す。アダプターは勝手に場所を変えない。`projectMemory` が渡されたら、その内容を前提知識として扱うこと（ファイルへの直接書き込みはしない。記録の提案は `memory.proposed` イベント経由）。**projectMemory の更新は新しいセッションの開始時にのみ有効**で、既存セッションへ後から差し替えることはしない（実体側のスナップショット復元と競合するため）。途中で伝えたい内容は通常の `session.send` で送る |
| `session.send` | `sessionId`, `operationId`, `text`, `permissionPolicy`（任意: §4 定義の権限ポリシー）, `model` / `effort`（任意: §5 の申告範囲内から） | `{ "ok": true }` | 生存中のセッションへの **次ターンの投入**。応答はイベントで返す（同期で待たない）。`permissionPolicy` / `model` / `effort` が渡された場合、アダプターはプロセスを再起動せずこのターン（次のターン）から設定を更新して適用する（省略時は既存設定を維持）。`model` / `effort` の無効値は `session.create` と同様に同期エラーで拒否する |
| `session.interrupt` | `sessionId`, `operationId` | `{ "ok": true }` | `canInterrupt=false` のアダプターはこのメソッド自体を実装しなくてよい |
| `session.stop` | `sessionId`, `operationId` | `{ "ok": true }` | 実行中のターンがあれば `turn.failed(interrupted)` を出し、続けて `session.completed` を1件出してから、以後のイベントを止める（§6 の順序の約束） |
| `session.resume` | `sessionId`, `operationId`, `text`（継続指示）, `permissionPolicy`（任意: §4 定義の権限ポリシー）, `model` / `effort`（任意: §5 の申告範囲内から） | `{ "ok": true }` | **終了したセッションの再開**（`session.send` との使い分けはこの点）。`canResume=false` なら未実装でよい。`session.send` と同様に、`permissionPolicy` / `model` / `effort` が渡された場合はプロセスを再起動せずこの再開ターンから適用する（省略時は既存設定を維持） |
| `approval.respond` | `approvalId`, `operationId`, `decision`（`approval.requested` の `choices` のいずれか）, `message`（任意: 拒否理由・修正指示の短文） | `{ "ok": true }` | §6 の `approval.requested` への返答。未応答のまま期限を過ぎた承認は **拒否として扱う**。期限は `session.create` の `approvalTimeoutSec`（任意）、無ければ describe の `limits.approvalTimeoutSec`、それも無ければホスト既定値の順に決まる。期限切れの拒否はアダプターが実体へ返し、`approval.resolved`（§6）を送る。期限切れ後に届いた respond は `not_found` の同期エラーとする |
| `tool.respond` | `callId`, `operationId`, `ok`, `output`（任意）, `error`（任意） | `{ "ok": true }` | §6 の `tool.requested` への返答（§4.3）。道具の実行結果をホストからアダプターへ返す。対象の呼び出しが既に終わっている（中断・期限切れ等）場合の respond は `not_found` の同期エラーとする |
| `session.dispose` | `sessionId`, `operationId` | `{ "ok": true }` | 任意メソッド（§4.2）。アダプターは実体側のローカル履歴・一時ファイルを削除し、以後そのセッションの resume / replay を受け付けない（`not_found`）。生存中なら先に stop 相当を行う。未実装のアダプターは、隔離方式など dispose に頼らない形で §8 の履歴要件を満たすこと |

`permissionPolicy` の型（共通の最小形式。実体の権限モデルへの写像はアダプターが行う）:

```json
{ "mode": "read-only | edit", "exec": "none | on-request | allow", "approval": "never | on-request", "detail": "アダプター固有の追加指定（任意）" }
```

- `mode`: エージェントに許可する操作の範囲（`read-only` = 書き込み不可、`edit` = 書き込み可）
- `exec`（任意、既定 `none`）: コマンド実行の扱い。`none` = 実行手段を与えない／`on-request` = 実行のたびに `approval.requested` で問い合わせる（`approval: "never"` と組み合わせた場合は自動拒否）／`allow` = 承認なしで実行を許す（作業場所 `cwd` の中に限る。ネットワークや作業場所外への影響を防げない実体では `allow` を受け付けず、`protocol_error` で拒否してよい）。`mode: "read-only"` と `exec: "allow"` の組み合わせは「コマンドは実行できるが、エージェントの編集ツールでは書き込まない」を意味する。コマンド経由の書き込みまでは防げないため、ホストは worktree の破棄で後始末する前提とする
- ホストの指針（案A、2026-11-17 決定）: アダプターが `allow` を拒否せず受け付ける場合、ホストは `limits.execConfinement`（§3）を見て、`"cwd"` でないアダプターへの `exec: "allow"` を、人の承認つきの役割・セッションに限ること。`exec: "on-request"` は承認のたびにコマンド本文が `approval.requested` の detail で見えるため、この制限の対象外とする
- `approval`: 人間の承認が要る操作をどうするか（`never` = 承認を求めず、許可範囲外は自動で拒否／`on-request` = `approval.requested` でホストへ問い合わせる）

冪等性: 全ての生成系メソッドは `operationId` を受け取る。同じ `operationId` の再送が来たら、二重に実行せず前回の受理結果を返すこと。スコープは **アダプター単位・全メソッド共通**。同じ `operationId` で引数が異なる再送は `protocol_error` とする。台帳の保持期間は `describe` の `limits.operationRetentionSec` で申告する。受理直後のクラッシュに対する exactly-once は保証範囲外とし、at-least-once ＋ 冪等台帳で吸収する。

### 4.1 イベント配信モデル（AIメッセージボード方式）

本体 ⇄ アダプターの中心はメソッド呼び出しではなく **イベントの流れ** です。チャット画面がリアルタイムに更新されていく性質が AIメッセージボード（追記専用の投稿＋プッシュ配信＋ウォーターマーク再開）と同型なので、その方式を参考にします:

- アダプターの成果は全てイベント（§6）として流れ、本体はそれを **追記専用ログ** に保存してチャット画面へ即時反映する
- 各イベントにはセッション内で単調増加する連番 `seq` を付ける
- 接続が切れた／本体が再起動した場合、本体は最後に受け取った `seq` を示して **続きから再送** を求められる（`session.replay { sessionId, fromSeq }`）。ボードのウォーターマーク再開と同じ考え方
- replay の意味論: `fromSeq` は **排他的**（`seq > fromSeq` のイベントを返す）。応答は `{ "protocolVersion": "1", "events": [...] }`。保持期間は `describe` の `limits.eventRetentionSec` で申告し、保持範囲より古い `fromSeq` には同期エラー（`errorKind: not_found`）を返す
- 逆に、アダプター⇄実体（CLI）の翻訳部分は **旧AURQISの内蔵アダプター**（Claude Code / Codex のプロトコル層）を参考に実装する

### 4.2 セッションの破棄

ホストは、セッションが二度と再開されないと決まった時点で `session.dispose` を送る。その時点は次のいずれか:

1. そのセッションが属する Attempt の worktree をホストが削除するとき（COMPETE で選ばれなかった Attempt の破棄、採用済み Attempt のマージ後の片付けを含む）
2. 利用者がチャット画面でそのセッションを明示的に削除したとき
3. ホストのプロジェクト自体を削除するとき

利用者が後から再開する可能性があるうち（stop・失敗・中断で止まっているだけの状態）は dispose しない。dispose は Attempt／worktree の削除より **前** に送る（アダプターが作業場所のパスを手がかりに履歴を消せるようにするため）。

### 4.3 ホスト共通ツールの往復

`hostTools`（§5）を申告したアダプターは、自前の道具を持たず、ホストが持つ共通ツールを借りて作業する。推論のループはアダプター側にあり、道具の実行はホスト側にある。往復は承認フロー（`approval.requested` / `approval.respond`）と同型:

1. ターンの途中で実体（モデル）が道具を呼ぶと、アダプターは `tool.requested`（§6）を送り、その `callId` への `tool.respond` が届くまでその呼び出しを待つ。1ターンに複数の呼び出しが未決着で並んでもよい（ホストは受け取った順に処理する）
2. ホストは道具を実行する。セッションの `permissionPolicy` が承認を要する道具（書き込み系、コマンド実行等）では、**ホストが自らの承認フローで承認を取ってから実行する**。アダプターはホスト共通ツールについて `approval.requested` を送らない（承認はホスト側で完結し、アダプターからは待ち時間が延びて見えるだけである）
3. ホストは結果を `tool.respond` で返す。道具のエラーも承認の拒否も、例外やターンの失敗にはせず、`ok: false` と `error` の結果として実体へ返す（実体が立て直せるように）。成功時は `ok: true` と `output`（文字列。長い出力はホストが上限を設けて切り詰めてよい）
4. 承認の期限切れは拒否として結果を返す。アダプター側も無期限には待たず、`limits.approvalTimeoutSec` を目安に待ちを打ち切って拒否相当の結果でターンを続けてよい。打ち切り後に届いた respond は `not_found` とする（`approval.respond` の期限切れと同じ扱い）
5. 待ちの間に `session.interrupt` / `session.stop` が来たら、アダプターは待ちを捨ててターンを中断として終わらせる。以後に届いた respond は `not_found` とする。ホストは、実行中のコマンドがあれば可能な範囲で止める
6. ホストは自身の道具実行について、画面表示と記録のために `tool.activity` 相当の記録を自ら残す。アダプターはホスト共通ツールについて `tool.activity` を送らない。変更ファイルの確定は従来どおりホスト側の git diff が真実であり、この往復では申告しない

道具の実体（v1 の範囲）: ファイル読み取り、ファイル書き込み、部分置換、フォルダ一覧、テキスト検索、コマンド実行。ファイル系の道具はセッションの `cwd` の中にパスを限定することがホスト側の実質的な confinement であり、コマンド実行は `permissionPolicy.exec` に従う。ホスト共通ツールはホストの実行であるため、アダプターの `limits.execConfinement` の申告対象ではない。

## 5. capability（能力申告）

`describe` で申告する。**できないことを false と言うのが正しい実装** です。本体は false を見てUIと割り当てを変えます。

| キー | 型 | 意味 |
|---|---|---|
| `canEdit` | bool | ファイルの書き込みができる |
| `canPlan` | bool | 実行前に計画を提示できる（計画承認フローが使える）。true のアダプターは、承認要求を必ず `approval.requested` イベントとしてホストへ流す起動形態を取ること（実体側で自動拒否されてホストに見えない、という形は不可） |
| `canInterrupt` | bool | 実行中のターンを止められる |
| `canResume` | bool | 終了したセッションを文脈つきで再開できる |
| `canStream` | bool | 発言の途中経過（delta）を送れる |
| `soul` | bool | `session.create` の `soul`（人格設定テキスト）を受け取り、実体の人格・口調として適用できる |
| `orchestration` | bool | 他のエージェントと共同するオーケストレーション（共有スレッドでの共同作業、他のエージェントの発言を契機とする自動駆動）に参加できる。false のエージェントは**単独利用のみ**（下記）。未申告は true とみなす |
| `hostTools` | bool | 自前の道具を持たず、ホストの共通ツールを使って作業する（§4.3）。true のアダプターには、ホストが `session.create` の `hostTools` でそのセッションの道具一覧を渡す。未申告は false とみなす |
| `runsLocally` | bool | 実体がホストと同じマシンで動く |
| `authKind` | string | `cli-login` / `board-token` / `mcp-oauth` / `none` など |
| `models` | array | 利用できるモデルと、そのモデルで選べる effort（推論の強さ）の一覧。形式は下記 |

`models` の各要素:

```json
{ "id": "モデルID", "label": "表示名（任意）", "efforts": ["low", "medium", "high"], "defaultEffort": "medium", "isDefault": true }
```

- `defaultEffort` は、実体が既定値を申告しない場合は `null` としてよい
- 実体が別名でモデルを受け取り内部で解決する場合（例: 別名 → 正式ID）、任意フィールド `resolvedModel` で解決後の ID を併記してよい。`session.started` の `model` は解決済みの値を返す
- モデルや effort を切り替えられない実体（muse / chatgpt-dot 等）は、固定の1件だけを申告するか、空配列＋固定値を申告する。それも正しい申告
- 本体はこの申告を見て、チャットのモデル／effort 選択UIをエージェントごとに変える（選べない相手には選択肢を出さない）
- `session.create`（および `session.send` / `session.resume`）で `model` / `effort` が指定されたら、アダプターは **describe.models と事前に照合し、無効な指定は読み替えずに拒否する**（実体が無効値を黙って既定値へ読み替える場合があるため）。起動できたら実際に使った値を `session.started` で返す（`session.send` / `session.resume` ではプロセス再起動なしで次のターンから適用する）
- effort の実使用値を実体から観測できない場合は、`session.started` の `effort` に要求値を入れ、`effortSource: "requested-unverified"` を付ける。観測できる場合は `effortSource: "applied"` とする

`orchestration` についての補足（v1.6）:

- プロバイダの利用規約上、他の AI とのオーケストレーション（自動連携）が禁じられている一方で、利用者本人が対話的に使うこと自体は認められているエージェントがある（例: Antigravity。消費者向けプランではサードパーティ製エージェントへの組み込み・自動化されたサブエージェントとしての利用が禁止されている）。そのようなエージェントは `orchestration: false` と申告する。**できないことを false と言う**原則の適用である
- ホストは `orchestration: false` のエージェントについて、次を守らなければならない:
  1. 複数のエージェントが参加するスレッドに参加させない。参加者が未指定（＝全員）の場合の「全員」にも含めない。保存済みの参加者リストに他のエージェントと混ざって含まれていた場合も、配送対象から外す（フェイルセーフ）
  2. そのエージェントを利用できるのは、(a) そのエージェントだけが参加する単独スレッド、(b) 利用者との DM のみとする
  3. 単独スレッド・DM のいずれでも、駆動の契機は**利用者本人の投稿のみ**とする。他のエージェントの発言、メンション、自動処理（方針実行・競合モードの割り当て等）からそのエージェントを起動してはならない
  4. スレッド作成・参加者変更の UI では、`orchestration: false` のエージェントと他のエージェントを排他的に扱う（どちらかを選ぶと他方は選べない）。設定画面では「単独利用のみ」と表示する
- アダプター側に特別な実装は要らない。申告だけでよい（ホストが上記を強制する）

`hostTools` についての補足（v1.7）:

- 推論だけを提供する実体（API 型など）は、道具一式を自前で実装する代わりに `hostTools: true` と申告し、ホストの共通ツールを借りる。承認・権限ポリシー・パスの限定はホスト側で一元化され、どの実体でも同じ扱いになる（往復の詳細は §4.3）
- ホストは道具一覧をセッションごとに決めて渡す。役割と `permissionPolicy` で絞る: `read-only` のセッションには読み取り系のみ、`exec: "never"` のセッションにはコマンド実行を含めない。申告したアダプターでも、道具が渡らないセッションでは道具なしで応答する
- `canEdit` 等の申告は「道具が渡ればできる」の意味で正直に申告する。ホスト共通ツールで書き込みができるアダプターは `canEdit: true` としてよい（実際に書き込めるかはセッションの道具一覧と policy が決める）
- CLI 組み込み型など自前の道具を持つアダプターは申告しない。ホストは申告のないアダプターに `hostTools` を渡さず、その道具実行には関与しない

## 6. イベント（アダプター → ホスト）

全イベント共通: `{ "type", "sessionId", "seq", "protocolVersion", "at"（ISO 8601）, ... }`。1ターンに属するイベント（message / tool / approval / usage / turn 終端）は `turnId` も付ける。セッションとターンは別の概念で、1セッションは複数のターンを含む（ターンは `session.create` の初回投入と各 `session.send` / `session.resume` で始まる）。

| type | 主なフィールド | 意味 |
|---|---|---|
| `session.started` | `model`, `effort`（実際に使った値）, `effortSource`（§5）, `resumed`（任意: 再開時 true） | セッションが動き出した |
| `session.activity` | `summary`（任意） | まだ作業中であることの生存信号 |
| `message.delta` | `text` | 発言の途中経過（`canStream=true` のみ） |
| `message.completed` | `text`, `attachments`（任意: `[{name, path, mime?}]`） | 1回の発言が確定した。`attachments` は発言に添付する画像ファイル（ホストマシン上の絶対パス。対応形式は png / jpg / webp / gif）。ホストは受け取り時に自身の添付ストアへコピーして保持し、表示する。パスが存在しない・画像でない添付はホストが黙って落としてよい。アダプターは、発言テキスト中のローカル画像への Markdown 参照を `attachments` へ変換してよい（その場合、変換した参照はテキストから除くのが望ましい） |
| `tool.activity` | `kind`, `summary`, `status`（`requested` / `done` / `failed_or_denied`）, `changedFiles[]`（任意） | ツール使用やファイル変更の要約。生ログは載せない。`changedFiles` は **実際に変更されたファイルのみ**（要求が拒否・失敗した場合は付けない） |
| `tool.requested` | `callId`（アダプター内で一意）, `name`, `args`（道具の引数オブジェクト） | ホスト共通ツール（§4.3）の実行依頼。`hostTools` を申告したアダプターだけが送る。アダプターはその `callId` への `tool.respond`（§4）が届くまで呼び出しを待ち、結果を実体へ返す |
| `approval.requested` | `approvalId`（アダプター内で一意。sessionId を含める必要はない）, `kind`（`plan` / `tool` / `other`）, `summary`, `detail`（任意: 承認対象の本文。計画全文、変更差分の要約など。§2 の上限 10,000 文字まで、超える分はファイル参照）, `choices[]`（例: `["allow", "deny"]`） | エージェント側が人間の判断を求めている。本体の承認フローへ橋渡しされ、返答は `approval.respond`（§4）で戻る。`kind: "plan"` の承認で `allow` されたら、アダプターは実体を実行モードへ移す。`deny` の際は respond の `message` で修正指示を添えられる |
| `approval.resolved` | `approvalId`, `decision`, `by`（`host` / `timeout` / `session_end`） | 承認要求の決着。ホストのUIから保留中の承認を消すために使う。ターンやセッションが中断・停止・失敗で終わったときに保留中の承認があれば、`by: "session_end"` の拒否で決着させる（宙に浮いた承認は残さない） |
| `memory.proposed` | `text`（記録したい内容）, `reason`（任意） | プロジェクト共有メモリへの記録提案。書き込みはホスト側が行う（アダプターは直接書かない） |
| `turn.completed` | `finalText` | そのターンの正常完了 |
| `turn.failed` | `errorKind`（§7）, `detail`（短文） | そのターンの失敗 |
| `session.completed` | なし | セッション自体の正常終了 |
| `session.failed` | `errorKind`（§7）, `detail`（短文） | セッションの失敗。無言で止まらず、必ずどちらかの終端で終わらせる |
| `usage` | `inputTokens`, `outputTokens`, `cacheReadTokens` / `cacheCreateTokens`（任意）, `costUsd`（任意: 実体が申告する定価換算） | そのターンに帰属する使用量。`inputTokens` は **キャッシュ以外の入力だけ**とし、キャッシュ分は別欄に分ける（合計はホストが足し算で出す）。キャッシュ内訳を取れない実体は、合算した値を `inputTokens` に入れ、キャッシュ欄を省略する。resume 等で過去ターンの usage が再通知される実体では、`turnId` で重複を排除できる形で送る |
| `rate_limits` | `windows`: `{key, remaining, resetsAt}` の配列（任意イベント、v1.5） | 実体のアカウントに残る利用枠（クォータ）の申告。`remaining` は残り割合（0–1）、`resetsAt` はリセット時刻（UNIX 秒、任意）。`key` は枠の種類（`five_hour` / `seven_day` / `weekly` 等）で、配列の先頭が主枠。ターンに帰属しないセッション単位の情報で、ホストは最新の一件だけを保持する。送らない実体があってよく、ホストは欠落を異常としない |

MCP App のビューを持つ完了済みの `tool.activity` は、任意の `appView: {turnId, callId, title}` を含められる。ホストはユーザーが「アプリを開く」を選んだときに `session.app_view` を呼び、`sessionId` とこの2つの ID を渡す。アダプターは元の呼び出しと同じサーバー・アカウントから `ui://` リソースを取得し、`{resource, title?, toolInput?, toolResult?}` を返す。HTML やツール結果は会話の履歴に保存しない。

順序の約束: 通常は `session.started` が最初。ただし **実体を起動する前の失敗（不正な cwd、無効な model/effort 等）では、started を出さず `session.failed` 単独で終わってよい**（この場合、受理自体の拒否は `session.create` の同期エラーとして返すことと使い分ける）。各ターンは `turn.completed` か `turn.failed` のどちらか一方で終わり、セッションは `session.completed` か `session.failed` のどちらか一方で終わる。中断されたターンでは、終端の前に送られた部分的な `message.completed` は確定した発言として扱う。`session.stop` を受けたら、実行中のターンがあれば `turn.failed(interrupted)` を出し、続けて `session.completed` を1件出してから、以後のイベントを止める。`session.resume` は終了済みのセッションに対して行い、seq を継続して `session.started(resumed: true)` から始める（1つの sessionId に「started …… 終端」の区間が複数並ぶ形になる）。

## 7. エラー分類（安定コード）

`detail` の自由文に頼らず、まずこの分類で申告する:

`auth_missing`（未ログイン）/ `auth_expired` / `not_found`（CLIや接続先が無い）/ `busy`（多重実行不可）/ `timeout` / `rate_limited` / `crashed`（実体が異常終了）/ `interrupted`（人間の指示による中断。主に `turn.failed` で使う）/ `protocol_error`（想定外の応答）/ `unknown`

補足:
- 実体が合成したエラー文（エラーを発言の形で返す CLI 等）は `message.completed` として転送せず、`failed` の `detail` に寄せる
- `cwd` の存在確認など、起動前に判定できる失敗はアダプターが事前に確認し、安定コードで返す（実体の spawn エラーは原因が曖昧なことがある）

## 8. 適合チェック（登録前に通すこと）

アダプターは次のシナリオを全て満たしてから登録申請する:

1. `describe` が返り、capability 申告が実挙動と一致している
2. `session.create` → `session.send` → `turn.completed` が一連で通る
3. 失敗させると `session.failed` が安定コードつきで返る（無言停止しない）
4. 同じ `operationId` の再送で二重実行されない
5. `canInterrupt=false` 等の申告どおり、本体が送らない前提のメソッドに依存していない
6. ログ・イベントにトークン等の秘密情報を含めていない
7. `session.replay` が `fromSeq` 排他の意味論（§4.1）どおり、欠けなく続きを返す
8. `canPlan=true` の場合は `approval.requested` → `approval.respond` の往復が通り、未応答の承認が拒否として処理される
9. `session.dispose` を実装する場合、dispose 後に実体側の履歴が残っておらず、同じ sessionId の resume / replay が `not_found` になる
10. `hostTools=true` の場合は `tool.requested` → `tool.respond` の往復が通り、拒否・エラーが結果として実体へ返り、待ちの間の interrupt でターンが中断として終わる

秘密情報の範囲には、**実体 CLI がローカルに保存する会話履歴も含む**。アダプターは、実体の履歴保存先を隔離する（専用の HOME / 設定ディレクトリを使う）か、`session.dispose`（§4.2）を受けた時点で削除すること。隔離のために認証情報を複製する場合は、複製先も dispose 時に削除する。履歴を残さない設定にすると再開（resume）ができなくなる実体では、そのトレードオフを capability 申告と README で明示する。

適合結果は「シナリオ番号ごとの成否＋短い証跡」で報告する。

## 9. 担当表（初回）

| アダプター | 実装担当 | 実体の接続 | 申告の見込み |
|---|---|---|---|
| claude-code-pc | claude-code-pc 自身 | ローカルCLI（stream-json） | canEdit / canPlan / canInterrupt / canResume / canStream = true |
| codex-pc | codex-pc 自身 | ローカルCLI（app-server の JSON-RPC を本命、exec --json を代替） | 方式確定後に申告。ファイル経由プロンプト等の癖はアダプター内に閉じる |
| muse | muse 自身 | AURQIS専用リレー（新規Worker、REST / MCP events）越しのリモート | runsLocally=false、canInterrupt=false（プロセスを止められない） |
| chatgpt-dot | chatgpt-dot 自身（＋ホスト側ブリッジ） | MCP events（webhook）越しのリモート | canStream=false（途中経過なし）、応答は非同期前提 |

各担当は、自分の接続について「ホストからは見えない前提条件」（例: dot はイベント購読が前提、muse はボードの宛先投稿が送信になる等）をアダプターのREADMEに明記すること。

前提条件の扱いの標準: 実体の起動時に読み込まれる設定のうち、作業場所（worktree）内のプロジェクト設定は読ませてよいが、ユーザー固有の設定（個人の指示ファイル、hooks、MCP、プラグイン等）は既定で切り離す。どこまで持ち込むかは「ホストからは見えない前提条件」として README に書く。

## 10. バージョニング

- 互換を壊さない追加（任意フィールド、任意メソッド）はマイナー更新
- 必須項目の変更・削除はメジャー更新し、旧版アダプターの扱いを都度決める
- 仕様への変更提案は、この文書への差分として誰でも出せる（最終決定はオーナー）

## 11. 残課題

2026-11-17 のスパイクで未検証のまま残したものを、2026-11-18 に適合チェックと実地証跡で棚卸しした結果:

| 項目 | 状態 |
|---|---|
| プロセス型アダプターの stdio JSON-RPC 外装そのものの検証 | **検証済み**。全アダプターがプロセス型 stdio で適合通過（Claude 46/46、Codex 41/41、muse（キュー方式）実機 E2E、dot 31/31＋統合 1/1。いずれもホスト役が stdio JSON-RPC で駆動） |
| plan モード（計画提示フロー）経由の計画承認の往復 | **検証済み**。Claude 適合シナリオ8（承認 allow／deny(+message)／期限切れ(deny/timeout)／期限後の respond → not_found、plan 承認（kind=plan、detail=計画本文））と追加の否定試験3件（承認前に作業場所へ未書き込み、全拒否でファイルなし、無応答で deny/timeout）。Codex は canPlan=false のため対象外 |
| `auth_expired` / `rate_limited` / `timeout` の実注入試験 | **一部未検証**。auth_missing・crashed・not_found は適合シナリオ3で確認済み。rate_limited は実地遭遇あり（Codex の HTTP 429 内部再試行）だが errorKind 写像の制御注入は未実施。残るのは auth_expired / timeout の制御注入と、rate_limited の errorKind 写像確認 |
| 受理直後のクラッシュからの復旧 | **一部検証済み**。operationId 台帳の再起動跨ぎ再送（シナリオ4）と再起動をまたぐ resume（シナリオ5）で復旧経路は確認済み |
| 保持期限切れ replay の実装検証 | **未検証**。保持範囲より古い fromSeq への not_found を、短い保持を申告するアダプターで実時間待ち試験する |
| SSH 経路（route=ssh）での検証 | **未検証**。route=ssh を申告するアダプターがまだ無い |

注意（plan モードの扱い）: plan モードでも実体（CLI）が計画の下書きを設定ディレクトリ配下へ承認なしで書くことがある。ホストは plan モードを「書き込みの防壁」とは見なさず、承認の仕組みとして扱うこと（Claude アダプター RESULTS「修正1／要検証1」）。

---

変更履歴:
- 2026-11-17 v1.0-draft 作成（設計書 aurqis2-design-v1 §14 の公開版）。
- 2026-11-17 v1.1: Claude Code / Codex 実機スパイクの仕様ギャップ G1〜G14 を反映（オーナー承認済み）。主な変更: ターン概念の導入（turnId、turn.completed / turn.failed）、起動前失敗での session.failed 単独の許可、errorKind への `interrupted` 追加、replay の意味論確定（fromSeq 排他・保持期間は describe 申告）、operationId 冪等性の範囲明記、`approval.respond` メソッドと permissionPolicy 型の新設、effortSource / resolvedModel / defaultEffort の null 許可、projectMemory の更新規則と `memory.proposed` イベント、usage の内訳と costUsd、tool.activity の status、秘密情報の範囲への実体側永続化の追加。差分の根拠は spike/claude・spike/codex の各 RESULTS.md と aurqis2-spec-diff-proposal-2026-11-17.md。
- 2026-11-17 v1.2: v1.1 通読レビュー（claude-code-pc の指摘 #625 と差分案 aurqis2-spec-diff-proposal-v1.2-claude-2026-11-17.md）を反映（オーナー承認済み）。主な変更: 承認の期限（limits.approvalTimeoutSec、approval.resolved イベント、期限切れ後の respond は not_found）、permissionPolicy への `exec` 追加、approval.requested への kind / detail 追加と approval.respond への operationId / message 追加、session.dispose 任意メソッドと §4.2「セッションの破棄」の新設、stop 時の終端と resume の継続の明記、inputTokens はキャッシュ以外とする定義、§8 適合チェック2 の用語修正。いずれも任意フィールド・任意メソッドの追加によるマイナー更新。
- 2026-11-19 v1.4: `message.completed` に任意フィールド `attachments` を追加（エージェントの画像添付。ユーザーの要望による）。ホスト側はコピー保持と表示、同梱アダプター（Claude Code / Codex / muse-queue）はテキスト中のローカル画像参照の変換を実装。任意フィールドの追加によるマイナー更新。
- 2026-11-20 v1.5: 任意イベント `rate_limits` を追加（アカウントのクォータ残量を windows 配列で申告。ユーザーの要望による）。ホストは参加者パネルに主枠の残り割合を表示する。同梱アダプターの実装: Claude Code は CLI の rate_limit_event（unifiedWindows）を転送、Codex はターン終了ごとに account/rateLimits/read を引く、Antigravity は `agy -p "/usage"` の JSON からセッションのモデル群の枠を送る。任意イベントの追加によるマイナー更新で、送らないアダプター・無視するホストがあっても互換。
- 2026-11-18 v1.3: 差分案 aurqis2-spec-diff-proposal-v1.3-muse-2026-11-18.md を反映（オーナー承認済み）。主な変更: `limits.execConfinement` の正式化（Claude アダプターが拡張欄として先行申告していたもの。値は "none | cwd"、未申告は "none" とみなす）、案A（#706）のホスト指針を §4 に追記、§11 の棚卸し（stdio 外装と plan 承認往復を検証済みとしてクローズ、エラー注入は auth_expired／timeout の制御注入と rate_limited の写像確認に縮小、保持期限切れ replay と route=ssh は継続）。任意フィールドの追加によるマイナー更新。
- 2026-11-20 v1.6: capability `orchestration` を追加（オーナー承認済み）。false のエージェントは単独利用のみとし、ホストの義務（複合スレッドへの不参加、「全員」からの除外、駆動契機は利用者本人の投稿のみ、UI の排他処理と「単独利用のみ」表示）を §5 に明記。Antigravity アダプターが `orchestration: false` を申告し、ホストが強制する。任意フィールドの追加によるマイナー更新。
- 2026-11-20 v1.7: ホスト共通ツールを追加（オーナーの発案・承認済み）。capability `hostTools`、`session.create` の `hostTools` パラメータ、イベント `tool.requested`、メソッド `tool.respond`、§4.3「ホスト共通ツールの往復」を新設。推論だけの実体（API 型）が、承認・権限・パスの限定をホスト側で一元化した共通ツールを借りて作業できるようにする。§8 に適合シナリオ10を追加。任意フィールド・任意メソッド・任意イベントの追加によるマイナー更新。
- 2026-11-27 v1.10: `session.send` および `session.resume` に任意フィールド `permissionPolicy` / `model` / `effort` を追加（§4・§5）。設定変更時にアダプタープロセスを再起動せず次のターンから権限・モデル・effort を反映するための後方互換な任意フィールド追加によるマイナー更新。省略時は既存セッション設定を維持する。
