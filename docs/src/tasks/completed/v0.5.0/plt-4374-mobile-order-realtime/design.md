# 複数人注文の同期設計

関連: [task.md](task.md)、実装 [PLT-4374](https://linear.app/issue/PLT-4374)、
[ADR-0006](../../../../architecture/decisions/ADR-0006-public-order-bff-worker.md)。

## 実装する動作

2026-09-11の実装依頼を受け、来店グループに1つの共有カートを持ち、参加者全員が編集し、
いずれかの参加者がまとめて1回確定する方式で実装する。各人が別注文を確定する方式は含めない。
印刷済みQRだけでは同じグループに入らず、「招待」「参加」の操作で共有を開始する。
追加注文はその参加者を現在のグループから外し、新しい個人グループで開始する。
他の参加者は確定済み注文を引き続き参照できる。キオスクのカートは端末内に維持する。

## 配備と認証の境界

`web/apps/order-bff` は独立したRust crate。Rust 1.95.0、workers-rs / worker-build 0.8.5を
固定し、`build/index.js` と `build/index_bg.wasm` をCloud App `fieldcafe-order-bff` に配備する。
UIはSSRと画面、同一originの `/api/order/*` 中継を持ち、BFFは `/v1/*` でFieldへのアクセスと
グループ調停を担当する。URLや店舗IDをブラウザから上流設定として受け取らない。

ブラウザは32桁の不透明IDをSecure・HttpOnly・SameSite cookieに持つ。
既存の `PUBLIC_ORDER_SESSIONS` KVにある `token/expiresAt/publicTokenHash` 形式を読み取り、
招待で参加した端末だけ `groupId` を追加する。UIとBFFは同じ既存namespaceをadoptする。
共有状態の正本はDOであり、KVの削除反映が遅れてもDO側の参加資格検証で拒否する。

参加リンクは10分間有効なランダムsecretをfragmentに含め、明示的な参加POSTで交換する。
DOにはsecretのハッシュだけを保存し、元のQRのハッシュ一致も必須とする。
1グループ20参加者、60 WebSocket接続まで。寿命はField sessionの期限に従う。
全員の退出時は閉鎖し、期限切れalarmで秘密情報・カートを削除し、復活防止のtombstoneを残す。
OriginはUIの中継とBFFのallowlistで確認する。WebSocketはOriginなしでも拒否する。

## 共有状態と競合

SQLite-backed Durable Object `OrderGroup` に、参加者、revision、カート、操作記録、
確定中のpayloadと冪等性キー、確定注文を保存する。同期的なSQLiteのload/saveの間にawaitを
置かず、読み込みから更新までを直列化する。確定済みsnapshotをHibernation WebSocketで配信する。
クライアントのメッセージはsnapshot要求だけとし、変更は検証したHTTP POSTに限定する。

数量は全体上書きではなく差分、再送は操作IDと内容ハッシュで重複排除する。
1行99個、合計200個、50種類、4000操作を上限とする。備考の置換はrevision一致が必要で、
他端末の変更を黙って上書きしない。備考は入力中のdraftを保持し、blurで同期する。
通信結果が不明な操作は同じID・同じ内容で手動再試行する。接続復旧は最新snapshotを取得し、
古いrevisionへ戻らない。再接続待ちは0.5〜15秒、表示中は20秒ごとに接続状態を確認する。

## 注文確定と状況通知

確定前にrevisionと入力を検証し、Field session・payload・冪等性キーを永続化してから
Fieldへ送る。同時確定と再送は同じ記録を利用する。結果不明時はカートを固定したまま
同じ注文を再確認し、別のキー・注文に切り替えない。上流は15秒でタイムアウト、応答は2MiBに制限する。
Fieldの処理失敗でsessionがunknownになる場合はスタッフ確認が必要で、自動再注文はしない。

商品、価格、販売可否、確定注文の正本はField。注文状況イベントの直接購読はまだないため、
接続のあるグループごとに5秒間隔でFieldの注文を取得し、変化を全参加者へ配信する。
したがってField由来の状態更新には通常最大約5秒＋通信時間の遅延がある。
誰も接続していなければField pollingを止め、期限切れalarmだけを保持する。

## 切替・プレビュー・rollback

Tachyon側 [PLT-4353](https://linear.app/issue/PLT-4353) / tachyon-apps PR #9496の
Durable Objects宣言対応が本番反映されてからBFFを登録・配備する。
BFFの既存session互換性とWasm/binding/migrationを確認後、UIの `ORDER_BFF_BASE_URL` を切り替える。
同時に両アプリを反映してUIだけ先に有効になる配備は避ける。

対応するBFFがないPR previewでは新BFFをdisabledにし、UIは既存経路を使う。
リアルタイムのpreviewはUI/BFF/Fieldテストデータと分離したbindingを組で設定して確認する。
本番BFFのURLをpreviewから参照しない。旧UI backendは移行期間のrollback用に保持する。
共有開始後のrollbackでは既存グループの書き込みを止め、結果不明注文をスタッフと確認する。
旧UIへ戻しただけでは共有カートを表示できないため、未確定グループを残した無条件rollbackはしない。

## 検証

実Wasm/workerdの2接続テストで同時追加、再送、競合、別グループ、再接続、同時確定、
状態配信、古いKV対応表による退出後アクセス、workerd再起動後のpending復元と同じキーでの再送を確認する。
ローカルの架空Field fixtureと独立した2ブラウザで、招待・参加、数量・日本語備考の同期、
確定、同じ注文番号、再読み込み、片方だけ追加注文を確認する。本番の注文・配備証明とは区別する。
