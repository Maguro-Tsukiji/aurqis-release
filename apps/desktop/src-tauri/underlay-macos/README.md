# AURQIS2 の Mac ブラウザペイン

対象は `aarch64-apple-darwin`、最低 OS は macOS 14.0。内部モジュール 1.0.0 の ZIP を `apps/desktop/vendor/aurqis-underlay-macos-arm64-1.0.0.zip` に置く。別の保管場所を使う場合は `AURQIS_MAC_UNDERLAY_ZIP` に絶対パスを指定する。ビルドは SDK とページタイトル拡張 `title-sdk/title-v1.tar.gz` の SHA-256 を照合する。拡張にはこの SDK 用の静的ライブラリと Sidecar 実行ファイルが入っている。

開発時は本体の `build-mac.command` を起動する。内部ZIPを配置したApple SiliconのMacで最低OSを14以上とする場合、専用のTauri設定を読み込む。起動後、右ペインの「＋」から「ブラウザを追加」を選ぶ。ページごとにタブを追加できる。ZIPを設定していないチェックアウトは互換ビルドで起動する。

アプリバンドルを作る場合は、Apple Silicon の Mac で次を実行する。

```sh
pnpm --dir apps/desktop exec tauri build --target aarch64-apple-darwin --config src-tauri/tauri.underlay-macos.conf.json --bundles app
```

`stage.py` は SDK と拡張を SHA-256 ごとの専用キャッシュに展開し、Sidecar.app を再署名する。`build.rs` は展開した `libCEFPane.a` をリンクし、開発用実行ファイルには展開先の Sidecar を渡す。アプリバンドルでは `Contents/Helpers/Sidecar.app` から起動し、ライセンスを `Contents/Resources/licenses/cef` に含める。通常の互換ビルドは従来のウィンドウを生成する。対象 OS とアーキテクチャを限定するため、専用設定は arm64・macOS 14 以上向けに使う。

`host.m` は Tauri のメイン文書と同じオリジンのメッセージを受け取り、タブごとの CEFPane に渡す。タブの切り替えや右ペインの開閉では表示だけを変え、ページの入力内容とスクロール位置を保持する。通常のウィンドウ終了時は終了待ちセッションの `pane.closed` が前面に届くまでウィンドウを保持する。WebKit が応答できない場合は待機時間を制限する。

ページタイトルの変更は、Sidecar が CEF のメインフレームのナビゲーションとタイトル変更を受け取り、CEFPane が文書・セッションに対応する `pane.title` を WebKit へ送る。イベントにはアドレスバーからの移動ごとに更新する `navigation` と、最大 512 UTF-16 コード単位の `title`、コミット済みの HTTP(S) URL が含まれる。URL は UTF-8 で 64 KiB までを独立した Mach データ領域で送る。アドレスバーで入力した履歴はそのまま保持し、コピーや入力欄への挿入には現在表示している URL を使う。

ローカルチャットのブラウザでカメラボタンを押すと、選択中のタブが表示した IOSurface から PNG を作成して下書きへ添付する。画像の長辺は最大 2048 px。ネイティブホストは発信元のメイン文書と表示中のタブを検証する。

### タイトル拡張の再生成

通常のビルドには同梱の拡張を使う。拡張を変更するときは Apple Silicon の Mac で、内部 SDK 1.0.0 のソースと、その `macos/.build/cef-sdk` に展開した CEF 158.0.6 を用意する。以下はリポジトリのルートから実行する。

```sh
python3 apps/desktop/src-tauri/underlay-macos/title-sdk/regenerate.py /path/to/aurqis-underlay-test
```

スクリプトは固定した入力ソースを一時ディレクトリにコピーし、`title.patch` と `PageTitle.h` を適用してコンパイルする。同梱バイナリは Apple clang 21.0.0 (clang-2100.4.1.1)、macOS SDK 27.2 で生成した。配布用に更新するときは `stage.py` の SHA-256 と `tauri.underlay-macos.conf.json` 内のキャッシュ名 (SHA-256 の先頭 12 桁) を更新する。ビルドは両者が一致することを確認する。
