# Windows x64で右ペインのブラウザを試す

Visual Studio 2022 の「C++ によるデスクトップ開発」、Windows SDK、Rust の x86_64-pc-windows-msvc、Node.js と pnpm 9.15.0 を使う。実行には WebView2 Runtime と D3D11 対応 GPU が必要。

AURQIS2 のルートで PowerShell を開く。検証プロジェクトが隣にある場合は次のコマンドで、検証済みの ZIP をそのまま使える。別の場所に置いた場合は Resolve-Path の引数を変更する。

```powershell
git pull --ff-only origin main
$env:AURQIS_WINDOWS_UNDERLAY_ZIP = (Resolve-Path '..\aurqis-underlay-test\windows\dist\aurqis-underlay-windows-x64-1.0.0.zip').Path
pnpm install --frozen-lockfile
pnpm --dir apps/desktop tauri dev --config src-tauri/tauri.underlay-windows.conf.json
```

同名 ZIP を apps/desktop/vendor/ に置く場合は環境変数を省略できる。ビルド時に版・通信仕様・アーキテクチャを照合し、専用の前面ページと CEF ランタイムを実行ファイルの隣に配置する。

インストーラーでの検証には、開発版を終了して次を実行する。

```powershell
pnpm --dir apps/desktop tauri build --debug --config src-tauri/tauri.underlay-windows.conf.json
```

右ペインの「＋」から「ブラウザを追加」を2回選ぶ。各タブでフォーム入力とスクロールを行い、タブの切り替えや右ペインの開閉後も両方の状態が残ることを確認する。125% と 150% で四辺のずれを物理 px で記録し、リサイズと倍率の異なるモニターへの移動後も測る。Google 検索欄で「きょう」を「今日」に変換し、確定の Enter で検索 0 回、次の Enter で 1 回となるかを確認する。タブの再オープン、終了通知、メニュー・モーダルを重ねたときの表示と入力先も本体で確認する。

### ページタイトルのビルド依存

`apps/desktop/vendor/cef-150.0.25-windows-headers.tar.gz` は、同梱ライブラリと同じ CEF 150.0.25 の公開 C API ヘッダー 42 件とライセンスを収録する。CEF の `tools/make_capi_header.py` と `tools/make_api_versions_header.py` による生成物を使い、Windows x64 で `include/capi/cef_browser_capi.h` が参照するファイルを収録した。`cef_net_error_list.h` は対応する Chromium リリースに由来する。CEF を更新する際はこのヘッダーと `stage.mjs` の対応バージョンも更新する。[CEF 326fdac](https://github.com/chromiumembedded/cef/tree/326fdac) · [Chromium 150.0.7871.290](https://github.com/chromium/chromium/blob/150.0.7871.290/net/base/net_error_list.h)

タイトルと表示中の HTTP(S) URL は各ワーカーの CEF UI スレッドで約 350 ミリ秒おきに確認する。URL は UTF-8 で 64 KiB まで通知する。入力面の表示を切り替えた後も監視は続く。手動確認では入力フォームに値を残したまま、非表示のページが JavaScript で `document.title` を変更した際に、そのタブだけ表示名が変わることを確認する。

再生成には Python 3 と x64 Windows 用 llvm-mingw の Clang を使う。CEF は `326fdac`、Chromium は `150.0.7871.290` を展開し、AURQIS2 のルートから実行する。スクリプトは公開 C API とバージョンヘッダーを生成し、コンパイラの依存リストにあるファイルと両プロジェクトのライセンスをアーカイブに収録する。

```sh
python3 apps/desktop/src-tauri/underlay-windows/package-title-headers.py \
  /path/to/cef-326fdac /path/to/chromium-150.0.7871.290 \
  /path/to/x86_64-w64-mingw32-clang++ \
  apps/desktop/vendor/cef-150.0.25-windows-headers.tar.gz
```
