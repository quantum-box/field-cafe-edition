# Field Cafe Staff（Whisker）

Field Cafe Edition のスタッフ向けモバイルアプリ。Rust と [Whisker](https://github.com/whiskerrs/whisker) で作る。
`~/git/tachyonfield-whisker`（TACHYON Field のモバイル版）を元にしている。

- TACHYON の Cognito でサインインし、`GET /v1/session` で扱える店舗を選ぶ
- 注文（進行中・履歴）：詳細画面の右上ボタンで「確認 → 準備開始 → できあがり → お渡し完了」と進める
- メニューと顧客の一覧・検索・詳細。メニューは追加・編集・削除もできる（名前・価格・カテゴリ・説明・公開）
- 一度読んだ一覧・メニュー・進行中の注文は端末に覚えておき、開いたらすぐ出して裏で取り直す
- Field Agent のチャット

接続先は本番の Cafe API（`https://fieldcafe-api.txcloud.app`、`src/api.rs`）。
Field を直接呼ばず、すべて Cafe API を通す（リポジトリ直下の README の方針）。

App Clip は Whisker 0.18 では作れないため、まだ入っていない。

## 店頭注文の割引

「メニュー」または「注文入力」から「割引管理」を開く。「新規」で名前、定額または定率、対象、除外する商品、最低額を設定する。登録済みの行を開くと編集と停止ができる。複数店舗の場合は「注文入力」で店舗を選ぶ。店舗未指定の割引は店舗未指定の注文だけで使える。

注文入力で商品を入れ、商品一覧の「割引」から1件選ぶ。合計に反映され、確認画面で対象と金額を確認できる。対象商品のオプションを含む小計に1回だけ適用する。定率は1円未満を切り捨て、定額は対象小計が上限。手入力の値引き、飲食割引券、クーポンとは併用できない。

未会計の注文を訂正するときは「金額を確認」で再計算し、「訂正を保存」で確定する。対象がなくなったり最低額を下回ったりすると割引が外れる。設定を編集・停止しても、受け付け済みの注文は受付時の条件を使う。

### 導入順

1. Field の注文DBに `20261220140000_cafe_counter_discounts.up.sql` を適用し、Field API を更新する。
2. Cafe API を更新する。認証済みの `GET /v1/menu/discounts` と `PUT /v1/menu/discounts` を使う。店舗は `store_id` で指定する。
3. スタッフアプリと会計明細を印刷するデスクトップアプリを更新する。旧APIへの割引注文の送信を避けるため、サーバーを先に更新する。

## Develop

```sh
# On an iOS Simulator (macOS only).
whisker run ios

# On an Android device or emulator.
whisker run android
```

Run `whisker doctor` first to verify your toolchain is set up for each
target.

## Edit

The UI lives in [`src/lib.rs`](src/lib.rs). Save any change and
`whisker run` hot-patches the running app in under a second, without a
restart. Only the components you edited are rebuilt, so state owned by
the rest of the tree is kept. Edits outside components (a helper
function, a type) or to `Root` rebuild the whole UI.

App-level metadata (bundle id, app name, Android / iOS deployment
settings) lives in [`whisker.rs`](whisker.rs). `whisker run` and
`whisker build` generate the native projects under `gen/` from it, so
there is nothing else to run. Edits there need a `whisker run` restart
since they reshape the generated project. Add plugin crates with
`cargo add`, then configure them in `whisker.rs`.

### Opening the native project in Xcode or Android Studio

To generate `gen/` without building or launching the app, for example to
open `gen/ios` in Xcode before the first `whisker run`:

```sh
cargo run --bin whisker-config --features whisker-config -- ios
```

Pass `android`, `desktop`, or `web` instead, or omit the platform to
generate all four.

## Build for release

Build the generated projects with Xcode or Gradle, or use `whisker build`:

```sh
# Android release APK
( cd gen/android && ./gradlew :app:assembleRelease )

# iOS Simulator .app (Release configuration)
xcodebuild -project gen/ios/<Scheme>.xcodeproj \
  -scheme <Scheme> -configuration Release \
  -destination 'generic/platform=iOS Simulator' build
```

The `gen/` tree is refreshed automatically on every `whisker run`;
delete it whenever you want a clean re-generate.
