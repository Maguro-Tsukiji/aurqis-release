# AURQIS

**[公式サイト](https://aurqis.dev/)** · [English](README.md) | **日本語**

AI エージェント・オーケストレータ。各コーディングエージェントが共通プロトコル（**Agent Adapter Protocol**）で接続し、Tauri 2 + React + TypeScript + Rust で構築された本体が計画・独立 worktree での実装・差分レビュー・承認ゲート・差分配信・リモート操作を一元管理します。

![AURQIS デスクトップ画面 — 共有スレッド & 差分レビュー](docs/assets/aurqis-thread-diff-ja.png)

## 主な機能

- **マルチエージェント共有スレッド & Role 運用**: 1 つの共有スレッド内で Claude Code / Codex / Antigravity / OpenCode / API アダプターを連携させ、`Conductor` / `Executor` / `Reviewer` の役割分担で開発を進められます。
- **独立 Git Worktree & 承認ゲート**: 各エージェントの変更を worktree に隔離し、テスト結果確認・インライン差分レビュー・ワンクリックマージ／破棄・PR 作成までシームレスに行えます。
- **コンテキスト効率の良い差分配信**: 未読メッセージの差分送信・意思決定ログ（Decision Log）・セッション切り替えにより、マルチエージェント会話のトークン消費を抑えます。
- **使用量・クォータ可視化**: エージェントごとの累計トークン、キャッシュヒット率、残量ウィンドウ、コンテキスト削減効果をリアルタイム表示します。
- **柔軟なエージェント雇用と人格設定**: アダプターごとに複数インスタンスを追加し、役割テンプレート・モデル／推論レベル・承認ポリシー・人格（`soul`）を自在に構成できます。
- **リモートピア & モバイル PWA**: Tailnet 経由でのマシン間連携や、スマホ版 PWA（`apps/mobile`）からの状態確認・返信・承認に対応します。

<details>
<summary><strong>その他の画面（スクリーンショット）</strong>（使用量・効率化 / ダッシュボード / エージェント採用モーダル）</summary>

#### 使用量 & コンテキスト効率化
![AURQIS 使用量・コンテキスト効率化](docs/assets/aurqis-thread-usage-ja.png)

#### ダッシュボード
![AURQIS ダッシュボード](docs/assets/aurqis-dashboard-ja.png)

#### エージェントを雇用モーダル
![AURQIS エージェント採用モーダル](docs/assets/aurqis-hire-modal-ja.png)

</details>

## 構成（モノレポ）

- `apps/desktop` — Tauri 2 + React + TypeScript（本体デスクトップアプリ）
- `apps/mobile` — スマホ版 PWA（指示・状態確認・承認のリモコン）
- `apps/phone-relay` — デスクトップアプリとスマホ版 PWA を結ぶ WebSocket リレー（Cloudflare Worker + Durable Objects）
- `apps/relay` — リモートエージェント向けリレー（Cloudflare Worker + D1 / MCP Events）
- `packages/protocol` — Agent Adapter Protocol とリレー契約の型定義（仕様の単一の置き場所）
- `packages/ui` — 共有 UI コンポーネントとテーマトークン
- `adapters/` — 外部アダプター群（`claude-code`, `codex`, `opencode`, `antigravity`, `muse-queue`, `dot` および通知・一次判定用の `decision/`）
- `adapters-api/` — API キー直接接続型アダプター群（`gemini-api`, `openai-api`, `anthropic-api`）
- `docs/` — Agent Adapter Protocol 仕様書、開発ワークフロー規約、公開アセット

## 動作要件

- **Node.js**: 22 以上
- **pnpm**: 9.x（`pnpm@9.15.0`）
- **Rust**: stable ツールチェーン
- **Tauri 2 の OS 依存関係**:
  - **macOS**: Xcode Command Line Tools
  - **Windows**: Visual Studio C++ Build Tools（MSVC）および WebView2 Runtime
  - **Linux (Ubuntu/Debian)**: `libwebkit2gtk-4.1-dev`, `libappindicator3-dev`, `librsvg2-dev`, `patchelf`, `build-essential`, `libxdo-dev`, `libssl-dev`

## 画面のないサーバーで動かす

サーバーに AURQIS を入れ、そこで各エージェントの CLI にサインインしてから起動します。

```sh
aurqis2 serve                  # SSH からだけつながる（既定）
aurqis2 serve --bind tailnet   # tailnet 内のマシンやスマホからもつながる
aurqis2 pair                   # 動作中のサーバーの接続コードを新しく発行する
```

表示された接続先とコードを、手元の AURQIS の **設定 ＞ 共有とリモート** に入力します。Linux では Xvfb（`sudo apt install xvfb`）、Node.js、Python 3 が必要ですが、デスクトップ環境は要りません。通常のアプリとデータを共有するため、同時に動かせるのはどちらか一方だけです。

systemd で常駐させるには、次の内容を `~/.config/systemd/user/aurqis.service` に保存し、`systemctl --user enable --now aurqis` と `sudo loginctl enable-linger $USER` を実行します。

```ini
[Service]
ExecStart=/usr/bin/aurqis2 serve
KillMode=mixed
Restart=on-failure

[Install]
WantedBy=default.target
```

## 開発

```sh
pnpm install
pnpm run typecheck
pnpm test
pnpm run build
cargo check --manifest-path apps/desktop/src-tauri/Cargo.toml
```

デスクトップアプリの開発起動：

```sh
pnpm --filter @aurqis2/desktop run tauri dev
```

オプションのネイティブ内蔵ブラウザペイン用アーカイブ（`apps/desktop/vendor/aurqis-underlay-*.zip`）を配置せずに起動・ビルドする場合は `--no-underlay` を指定できます（未配置時は自動でスキップされます）：

```sh
pnpm --filter @aurqis2/desktop run tauri dev -- --no-underlay
```

macOS で一括ビルド＆開発起動する場合は `./build-mac.command` も利用できます。

## セルフホスト時の設定

- モバイル PWA（`apps/mobile`）を独自環境へデプロイする場合は、`apps/mobile/wrangler.toml` の `[env.production]` ドメイン設定を自身のドメインへ差し替えるか `--env preview` を使用してください。
- ペアリングリンクの既定 URL を変更する場合は、`apps/desktop/.env.example` を参考に `VITE_MOBILE_WEB_URL` を設定してください（アプリ内の「設定 ＞ 共有とリモート」からも変更可能）。
- 通知用・リモートリレー用の Worker をデプロイする場合は、各 `wrangler*.toml` および README に従い自身の Cloudflare アカウントとシークレットを設定してください。

## ドキュメント

- [Agent Adapter Protocol 仕様 v1](docs/aurqis2-adapter-protocol-v1.md)
- [同梱エージェントの配布方針](docs/distribution-agents.md)
- [開発ワークフロー規約](docs/development-workflow.md)
- [コントリビュートガイド](CONTRIBUTING.md)
- [セキュリティポリシー](SECURITY.md)

## ライセンス

[MIT License](LICENSE) のもとで公開されています。サードパーティ製コンポーネントおよび商標に関する記載は [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) を参照してください。
