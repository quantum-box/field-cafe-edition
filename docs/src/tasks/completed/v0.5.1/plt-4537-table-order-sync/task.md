# 卓上QRの共有注文と同期専用BFF

[PLT-4537](https://linear.app/issue/PLT-4537) / [設計](design.md)。ADR-0007をPR #43で先にマージした。

UI WorkerがField通信と資格情報を持ち、Rust Workerは卓ごとの参加、共有カート、確定記録、状態配信を担当する。同じ卓上QRを開いた同席者は自動で同じ来店に参加する。スタッフは注文キューでQRと対象卓を確認し、会計・退店後にその来店を終了する。

- [x] Rust BFFからField通信・資格情報・KVを除去。
- [x] 卓上QRからの自動参加、確定、追加注文、スタッフ終了、旧世代の拒否。
- [x] Field応答不明時は同じ参照・本文・冪等性キーを維持。
- [x] public-order 0.5.0 → 0.5.1、Rust BFF 0.1.0 → 0.1.1、desktop 0.3.4 → 0.3.5。
- [x] Web 79 tests、desktop 116 testsと両フロントbuild/typecheck、Rust 8 tests・Wasm clippy・release build・実workerd integration。
- [x] UI/Rustの2Workerと架空Fieldで2ブラウザ検証。招待なし参加、双方編集、reload保持、1件の注文、2回目の注文、staff終了、旧member401・旧staff世代409、新規空カート、終了画面を確認。

本番配備・実Fieldの2端末確認・有効化は[配備タスク](../../../todo/plt-4537-order-sync-production/task.md)で継続する。実装Readyは配備完了を意味しない。前提: Tachyon #9496（DO/Worker secret）とField #1385（スタッフQR所属確認）。本番UIはdisabledのままで先に安全に配備できる。
