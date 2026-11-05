# 卓上QRによる同期注文の実装・本番有効化

状態: 完了（2026-11-05）。本番配備と独立2ブラウザ・実Fieldの検証を完了。

実装: [PLT-4537](https://linear.app/issue/PLT-4537)。配備・検証: [PLT-4552](https://linear.app/issue/PLT-4552)。[設計](../../completed/v0.5.1/plt-4537-table-order-sync/design.md)。
[実装記録](../../completed/v0.5.0/plt-4374-mobile-order-realtime/task.md) と
[同期設計](../../completed/v0.5.0/plt-4374-mobile-order-realtime/design.md) を参照。

ADR-0007はPR #43で先にマージした。本番配備はTachyon側のDO宣言対応が前提となる。
ローカルのテスト成功やWrangler dry-runを実配備の完了とは扱わない。

- [x] Field通信をUIへ戻す責務と卓上QR・来店世代をADR-0007で定義する。
- [x] Rust BFFのField通信・資格情報保持を除き、UIの認証済み同期経路へ置換する。
- [x] 卓上QRからの自動参加、追加注文、スタッフによる来店終了を実装・検証する。
- [x] 空のORDER_BFF_BASE_URLによりCloud App配備が失敗する設定を直す。
- [x] PLT-4353 / tachyon-apps PR #9496の競合解消・merge・本番反映を確認する。
- [x] Rust BFFを先に登録・配備し、Wasm、SQLite DO binding/migrationを確認する。
- [x] 稼働中のsession互換性を確認後、UIのORDER_BFF_BASE_URLを切り替える。
- [x] 分離したテストデータで、txcloud.appの2端末から共有、同時確定、再接続、reload、期限切れ、グループ分離を検証する。
- [x] Miniflareで別途記録したTCP FIN遅延と区別して、実配備のWebSocket終了を確認する。
- [x] 検証用データを片付け、配備証拠を記録する。

本番データに接続するリアルタイムpreviewは作らない。previewを使う場合は、UI/BFF/Fieldテストデータとbindingを組で分離する。

マージ時点の本番UI `ORDER_BFF_BASE_URL` は `disabled`とし、既存Field直結を継続する。
BFF未配備の状態でマージだけを理由に接続先を切り替えない。

ローカル: Web 79 tests、desktop 116 tests、両フロントbuild/typecheck、Rust 8 testsと実workerd integration成功。UI Worker + Rust Worker + 架空Fieldの2ブラウザで招待なし参加、双方編集、reload保持、注文1件、追加注文2件目、staff inspect/end、旧member401・旧staff世代409、新規空カートを確認。Fieldスタッフ認可の前提はPR #1385。実Field本番確認は未実施。

## 2026-09-11 配備の進捗

- Cafe PR #44をマージ済み。管理コンソールはcommit `a72d4db7` の本番build `bld_01m27qzr554ebryb9f1rtnfn1h` が成功。
- UIの自動build `bld_01m27qzxjq09hzjdbtkyg1249v` は同期secret未登録で停止。既存の本番は切り替わっていない。
- 基盤PR #9496は競合解消、Worker secret登録対応、CI生成物修正済み。Field PR #1385の認証付きブラウザ試験も成功。両PRの残るCIと本番反映を確認する。
- 有効化用のpublic-order 0.5.2を準備。productionの接続先を同期Workerへ変更し、previewはdisabledを維持する。生成binding型がURL文字列になっても切替判定を型検査できるようにした。Web 79 testsとbuild/typecheck成功。
- 本番検証は既存の「Field Cafe 検証」テナント内の専用QRで実施する。検証注文のキャンセル、QRの無効化まで実施し、結果を追記する。

有効化変更のマージ条件は、Fieldのスタッフ用QR所属確認と同期Workerの本番稼働、および両Workerの同期secret解決を確認できること。本番の共有注文確認はその後の別ゲートとする。

## 2026-11-05 本番再検証

- CLIで確認した有効な本番配備は UI `dep_01m6940jyz2dk6h8kvxwm3v6mp`
  （build `bld_01m693x1prydfcrvgrya2ewkgj`）、BFF
  `dep_01m693zyf17p6dj1yywndk1q69`（build `bld_01m693wyk0d50vrhqgpt77qg0f`）。
  両方とも main `1af955993e2c9334b892c6ad49b8aac86c56732e`。
  `ORDER_BFF_BASE_URL` は本番BFF URL、BFF `/healthz` は200。
  以前の本番未配備という記録は解消済み。
- 実Fieldの検証テナント `tn_01m167tsq19ahrck76410d213n`、検証店舗
  `sto_01m6b57s6ex71svnwsdekfr6p1` に専用卓を作成。
  ChromeとCodex内蔵ブラウザの独立したcookieで「2人で注文中」を確認。
- 商品、検証オーツのオプション、備考、合計1,200円が双方へ反映。
  Chromeのreloadでカート復元。両端末で確定ボタンを並行操作し、Fieldに新規注文が
  1件だけ作られ、双方に同じ注文番号 `SK-5ff41562e12ed7cb` が表示された。
- 追加注文 `SK-40a4aa0f43f7ade5`（600円）は別のField sessionで作成。
  注文IDは `co_01m6mpmey61t3hdf870kx6ksx3`、`co_01m6mppcmxedmnh0a3dvw805bt`。
  Fieldの明細にオプション・備考・卓番号 `TEST1105` が保存されていた。
- CafeスタッフAPIで確認・準備中・準備完了を操作し、公開注文状況の更新を確認。
  2件とも取消して `cancelled` を確認済み。
- スタッフ来店終了でブラウザに「この卓の利用が終了しました」を表示。
  新しい来店は空カートとなり、古いvisit IDによる終了要求は409、
  新しい来店がactiveのままであることを確認。
- 別の専用卓はField session TTLを90秒に設定し、自然期限切れ後の
  終了画面とスタッフinspectの `active: false` を確認。
- 追加注文に移る際、reload済みの端末で本文が空になる不具合を発見。
  共有注文でも最初にメニューを読み込み、共有注文状態を表示に再適用する修正を追加。
  旧実装で回帰テスト2件が失敗し、修正後に成功。公開UI全114件とproduction build成功。
  修正版の本番確認と専用QRの無効化も完了。詳細は以下。

### 実WebSocketの終了確認

別の検証専用QR（Field session TTL 45秒）をcurlで開始し、NodeのWebSocket
クライアントを本番 `/api/order/group/events` に接続した。
スナップショットを受信後、自然期限切れにより `session-ended` を受信し、
Close code `1008` / reason `session ended` で終了した。クライアント強制切断や
終了タイムアウトではない。同じcookieの `/api/order/group` は401になった。
90秒のブラウザ用QRと、この45秒のQRはスタッフstop APIで無効化済み。


### 修正版の配備と最終確認

- 修正PR [#99](https://github.com/quantum-box/field-cafe-edition/pull/99) は全15チェック成功後にマージ。
  main commit `5ce526bae347a73ee1937c37bf1f0dbf0a109964`。
- 新しい有効なUI本番配備は `dep_01m6mqevjx020yqr9ccvvr050b`、build
  `bld_01m6mqcwzpt2th8mcx9t3m4v5b`（自動push）。同じcommitの手動build
  `bld_01m6mqcxng1fgrbsqy1158r22e` も成功。
- 本番更新前の来店・cookieをそのまま使い、更新後に両端末をreloadして共有を維持。
  修正確認用の注文 `SK-f6f47be02d2769df` / `co_01m6mqjm0hb5860rt7em4yt320`
  （600円）が両端末に表示された。注文確定後に両端末をreloadし、片方から追加注文を
  開くと両方に空のメニューが表示されることを確認。本文が空になる問題は再現しない。
- 最後の修正確認注文も `cancelled` を確認。作成した注文は計3件、すべて取消済み。
  卓の来店を終了し、作成したQRは計3件とも無効化して `enabled: false` を読み戻した。
  元から存在する商品・店舗・QRは変更していない。
- 基盤PR #9496は2026-09-11にマージ済み（`6b8f95ead7f7e6921bf57ef3ff314b3cd69fd5f6`）。
  稼働BFFでの状態共有、自然期限切れ、WebSocket Closeまで確認したため、
  SQLite DO / migration の本番動作も通しで確認できた。
- 「2端末」はChromeとCodex内蔵ブラウザの独立したcookie環境での検証。
  物理スマートフォン2台やWi-Fi断の試験ではない。切断・復帰はブラウザreloadで確認。
  スタッフ状態変更・卓終了は認証済み本番APIで確認した。スタッフのブラウザは
  サインインと店舗選択画面までで、このユーザーの一覧には検証テナントがないため、
  別の実店舗を選択して注文を変更することはしていない。
