# メニューの写真の設計

## 調査結果（tachyonfield main）

| 項目 | 状態 | 根拠 |
|---|---|---|
| 商品マスタの画像項目 | あり。`imageStorageKeys: string[]`（URL ではなくストレージキー）。作成・更新で受け付け、省略時は維持 | `apps/api/src/field_order_product_api.rs:50,79,958` |
| ストアフロントへの投影 | キーはストアフロント商品へコピーされ、`product_image_urls` で URL 化される | `apps/api/src/order_product_storefront.rs:146-171`、`packages/commerce/src/adapter/axum/storefront.rs:123,305` |
| 画像アップロード | `POST /v1/commerce/products/{id}/images/upload-url` → `{upload_url, storage_key}`、`.../images/confirm`。**ただし常に `not_supported`**（tachyon-sdk に storage インターフェースが未提供） | `storefront.rs:556,600-602` |
| 画像からの抽出 | `POST /v1/field/ocr/{entity_key}/draft`（multipart: `file` + `schema` JSON）。vision モデルを Field 側で呼び、呼び出し元の Bearer を引き継ぐ。`product` は `order:CreateProduct` が必要 | `apps/api/src/handler/generic_ocr.rs:57`、`generic_ocr.rs:59-76` |

## 方針

### 写真からのメニュー追加（実装済み）

- LLM は **Field の OCR エンドポイント経由**で呼ぶ。API キーは Field が持ち、
  Cafe API・端末には置かない。Cafe API は既存の Field 呼び出しと同じく
  スタッフの Bearer をそのまま渡す。
- Cafe API: `POST /v1/menu/extract`（本文は画像そのもの、`Content-Type` は
  JPEG/PNG/WebP/HEIC、10MB 上限。端末は長辺 2000px の JPEG に縮小して送る）
  → Field `/v1/field/ocr/product/draft` に `schema`
  （`name`, `price`, `category`, `description` の配列）を付けて転送し、
  `{ candidates: [{ name, price, category, description }] }` に整えて返す。
- 端末: `MenuPhotoImport.tsx`（`MenuAdmin.tsx` には差し込み1行のみ）。「写真からメニューを追加」ボタン → ファイル選択（カメラ可）→ 候補を表で表示。
  各行は編集・除外でき、価格は既存 Draft と同じく文字列で持つ。
  「選んだメニューを登録」で既存の `POST /v1/menu/items` を順に呼び、
  行ごとに成否を出す（失敗行は残して再試行できる）。公開状態の初期値は非公開。

### 商品写真の設定（Field 待ち）

`imageStorageKeys` に入れるキーは Field のストレージのものでないと、
ストアフロントの URL 化が壊れる。こちらで別ストレージ（R2 など）に置いて
キーだけ入れる案は、公開アプリ・他アプリで表示できないので採らない。

- Field 側で upload-url を実装（platform storage 対応）してもらう。
- 対応後の流れ: Cafe API `POST /v1/menu/items/{id}/image/upload-url` →
  端末が `upload_url` へ直接 PUT → `.../image/confirm` → `imageStorageKeys` を
  `[key]` で更新。削除は `[]` で更新。
- 一覧・フォームのサムネイルは、管理用の商品レスポンスに URL が乗るかで
  取り方が変わるため、Field の実装確定後に詰める。
- 公開アプリへの表示は同じタイミングの別タスク。

## テスト

- `tests/field_gateway.rs`: 抽出の転送（schema、Bearer、エラー変換）
- `desktop`: 候補の編集・除外・一括登録と部分失敗の表示
