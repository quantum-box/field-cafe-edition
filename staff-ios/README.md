# Field Cafe Staff（SwiftUI）

iPhone と iPad の店頭用アプリです。注文入力・注文ボード・注文履歴を起点に、左上のメニューからメニュー管理と顧客一覧に切り替えられます。両方の分野から Field Agent を開けます。注文入力・会計の流れは[スタッフアプリの操作ガイド](../docs/src/userguide/mobile/staff-app.md)で確認できます。

## 開発とテスト

Xcode 27 以降で `FieldCafeStaff.xcodeproj` を開き、`FieldCafeStaff` スキームを選びます。iOS 15 以降が対象です。外部パッケージのインストールは不要です。注文入力の検索にはデスクトップ版の `desktop/src/kanjiReadings.json` を同梱します。

テストは iOS 17 以降のシミュレータで実行します。実際の店舗には接続しません。通常の起動では本番 API を使います。「デモで試す」は公開デモのデータを使うため、個人情報は入力しないでください。

```sh
cd staff-ios
xcodebuild test -project FieldCafeStaff.xcodeproj -scheme FieldCafeStaff \
  -destination 'platform=iOS Simulator,name=iPhone 17' -parallel-testing-enabled NO
```

UI テストのローカル応答は Debug のシミュレータ専用です。テストのログイン情報とキャッシュは通常起動から分離しています。商品検索とキーボード、メニューの選択肢、注文確認、数量の訂正、提供、セットの内訳の設定と個別のチェック・取り消し、値引き、会計、履歴、顧客詳細を確認します。iPad では横幅 700 pt 以上で注文一覧が左に出ます。

注文ボードは注文ごとに送信の順序を保ち、未確定のチェック・段階・テーブル情報を確認済みの注文に重ねて表示します。端末に保存する一覧には確認済みの内容だけを使います。注文の受付や会計の完了はサーバーの応答後に表示します。

通信が遅い場合の動作は、単体テストの OptimisticBoardTests と UI テストの testCanCheckAndUndoBeforeServerResponds で確認できます。UI テストは提供の書き込みだけを保留し、古い注文一覧が返る間もチェックを付けたり外したりできることを確認します。

## SwiftUI の画面例

[スタッフアプリの操作ガイド](../docs/src/userguide/mobile/staff-app.md) と [Storybook のストーリー](../desktop/src/StaffApp.stories.tsx) では、同じシミュレータ画像を使用します。`desktop` で `npm ci`、`npm run storybook` を実行すると、[スタッフアプリの画面例](http://127.0.0.1:6006/?path=/story/staff-ios--menu) を開けます。

画面を更新するときは `xcodebuild test` に `-resultBundlePath` を付け、`xcrun xcresulttool export attachments` で [StaffUITests](FieldCafeStaffUITests/StaffUITests.swift) の添付画像を取り出します。会社名や注文がテスト用のデータであることを確かめてから、[共通の画像](../docs/src/userguide/mobile/images/swiftui/) を更新します。卓上 QR の追加注文は iPad のテストで撮影します。

## TestFlight

[Mobile TestFlight](../.github/workflows/mobile-testflight.yml) を引き続き使います。PR ではテストだけを実行します。main でのアプリや共有辞書の更新、`v*` タグ、手動実行では、テスト後に Release アーカイブを既存の `com.quantumbox.fieldcafe.staff` にアップロードします。バージョンは `0.3.<実行番号>`、ビルド番号はワークフローの実行番号です。

署名時にだけ、既存の暗号化ファイルと GitHub Actions の `WHISKER_CREDENTIALS_KEY` を使います。開発用の証明書は作りません。Apple の処理状況と内部テストの状態を App Store Connect で照会します。テスターの追加や既存ビルドの失効は行いません。

## 以前のビルドとの併用

`mobile/` の Whisker 版は比較検証用にそのまま残しています。通常の TestFlight でビルドするのは `staff-ios/` です。同じアプリ ID のため、同じ端末では更新によりインストール済みの版が切り替わります。比較には別々の端末かシミュレータを使えます。

- Keychain のサインイン情報、選択中の会社、ピン留めを引き継ぎます。起動時に会社へのアクセス権を再確認します。
- 未送信のカートと端末内のキャッシュは版ごとに分けています。更新前に入力中の注文を完了し、更新後は必要に応じてお店を選び直してください。
- 送信済みの注文、メニュー、顧客情報は既存の API から読み込みます。通信が途切れて注文の受付結果が分からない場合は、注文ボードや履歴を確認してから再送してください。
