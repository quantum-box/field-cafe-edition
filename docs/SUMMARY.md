# Summary

- [はじめに](../README.md)

# User Guide

- [スタッフアプリ（Field Cafe Staff）](src/userguide/mobile/staff-app.md)

# Architecture

- [ADR-0001: 公開注文アプリを Cloudflare Workers 上の TanStack Start で構築する](src/architecture/decisions/ADR-0001-public-order-cloudflare-tanstack-start.md)
- [ADR-0002: Field Cafe Edition を Tachyon Cloud Apps に載せる](src/architecture/decisions/ADR-0002-field-cafe-edition-deployment.md)
- [ADR-0003: スタッフ API をマルチテナントにし、認証を TACHYON へ委譲する](src/architecture/decisions/ADR-0003-multi-tenant-staff-api.md)
- [ADR-0004: ドッグラン受付を、スマートフォンからの事前受付として公開する](src/architecture/decisions/ADR-0004-public-dogrun-pre-reception.md)
- [ADR-0005: 管理コンソールをブラウザからも使えるように配備する](src/architecture/decisions/ADR-0005-admin-console-on-the-web.md)

- [ADR-0006: 複数人注文のBFFを独立したCloud App Workerにする](src/architecture/decisions/ADR-0006-public-order-bff-worker.md)
- [ADR-0007: Field通信を公開UIに置き、Rust BFFで卓の来店状態を同期する](src/architecture/decisions/ADR-0007-order-sync-and-table-visits.md)

# Tasks

- [Todo]()

- [In Progress]()
  - [卓上QRによる同期注文の実装・本番有効化](src/tasks/completed/v0.5.1/plt-4537-table-order-sync/task.md)
    - [設計](src/tasks/completed/v0.5.1/plt-4537-table-order-sync/design.md)
  - [ドッグラン受付の公開（事前受付）](src/tasks/in-progress/public-dogrun-reception/task.md)
  - [公開注文の TACHYON Field API 移行](src/tasks/in-progress/public-order-field-migration/task.md)
  - [モバイルオーダーとメニューシステム](src/tasks/in-progress/mobile-order-menu-system/task.md)
  - [顧客管理と受付記録の永続化](src/tasks/in-progress/customer-management/task.md)
  - [プロジェクトスキャフォールド](src/tasks/in-progress/project-scaffold/task.md)

# Completed

- [公開注文Worker v0.5.0]()
  - [モバイル注文の商品探索とカート編集](src/tasks/completed/v0.5.0/plt-4536-mobile-order-polish/task.md)
  - [モバイルオーダーの複数人同時注文とリアルタイム同期](src/tasks/completed/v0.5.0/plt-4374-mobile-order-realtime/task.md)

- [管理コンソール v0.3.3]()
  - [管理画面から店舗選択へ戻る](src/tasks/completed/v0.3.3/console-store-switch/task.md)

- [公開注文Worker v0.4.1]()
  - [公開注文のスマホ操作と注文継続](src/tasks/completed/v0.4.1/public-order-mobile-reliability/task.md)

- [v0.5.3]()
  - [Field定義によるドッグラン受付](src/tasks/completed/v0.5.3/plt-4343-dynamic-reception/task.md)

- [v0.5.1]()
  - [受付の住所入力](src/tasks/completed/v0.5.1/reception-address/task.md)
    - [設計](src/tasks/completed/v0.5.1/reception-address/design.md)
  - [Field会員受付APIへの接続](src/tasks/completed/v0.5.1/field-membership-reception/task.md)
    - [設計](src/tasks/completed/v0.5.1/field-membership-reception/design.md)

- [v0.1.1]()
  - [ドッグラン・セルフ受付](src/tasks/completed/v0.1.1/dog-run-reception/task.md)
- [v0.4.0]()
  - [QR・キオスク対応の注文導線](src/tasks/completed/v0.4.0/qr-kiosk-order-entry/task.md)

- [受付ステップの配置とField郵便番号API連携](src/tasks/completed/v0.5.4/reception-postal-address/task.md)

- [PLT-4537 共有注文の本番有効化](./src/tasks/todo/plt-4537-order-sync-production/task.md)

- [PLT-4552: BFF production environment declaration](src/tasks/completed/v0.1.2/plt-4552-bff-production-environment/task.md)
