import SwiftUI

struct OrderDetailsView: View {
    let order: Order
    @EnvironmentObject private var board: LiveBoard
    @Environment(\.dismiss) private var dismiss
    @State private var details = GuestDetails()
    @State private var ready = false
    @State private var error: String?

    var body: some View {
        StaffNavigation {
            Form {
                if let error { Notice(error, retry: ready ? nil : { Task { await load() } }) }
                if ready {
                    GuestForm(details: $details, differentMemos: order.commonMemo == nil && order.items.contains { $0.note?.nonBlank != nil })
                } else if error == nil { ProgressView() }
            }
            .navigationTitle(order.reference)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { CancelButton() }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") { save() }.keyboardShortcut(.return, modifiers: .command)
                        .disabled(!ready || !details.valid || board.savingDetails(order.id))
                }
            }
            .task { await load() }
        }
    }

    private func load() async {
        if let draft = board.draftDetails(order.id) {
            details = GuestDetails(table: draft.tableNumber ?? "", note: draft.note ?? order.commonMemo ?? "",
                                   visitType: draft.visitType, guestCounts: draft.guestCounts)
            error = "保存できなかった入力内容です。確認してから保存してください。"
            ready = true
            return
        }
        do {
            let saved: OrderDetails = try await board.client.get("/v1/orders/\(order.id)/details")
            details = GuestDetails(table: saved.tableNumber ?? "", note: order.commonMemo ?? "",
                                   visitType: saved.visitType, guestCounts: saved.guestCounts)
            ready = true
            error = nil
        } catch { self.error = message(for: error) }
    }

    private func save() {
        guard ready, details.valid else { return }
        let body = OrderDetails(details, original: order.commonMemo ?? "")
        if board.saveDetails(body, for: order) { dismiss() }
        else { error = "注文の状態が変わりました。閉じて最新の内容を確認してください。" }
    }
}

struct DiscountView: View {
    let order: Order
    @EnvironmentObject private var board: LiveBoard
    @Environment(\.dismiss) private var dismiss
    @State private var counter: Counter?
    @State private var percent = false
    @State private var amount = ""
    @State private var reason = ""
    @State private var error: String?
    @State private var working = false

    var body: some View {
        StaffNavigation {
            Form {
                if let counter {
                    Section(order.destination + "　" + order.reference) {
                        ValueRow("小計", yen(counter.subtotalYen))
                        ValueRow("値引き", yen((counter.discount ?? 0) / 1_000_000))
                        ValueRow("合計", yen(counter.total / 1_000_000)).font(.headline)
                    }
                    Section("注文全体の値引き") {
                        Picker("単位", selection: $percent) {
                            Text("金額（円）").tag(false)
                            Text("割合（%）").tag(true)
                        }.pickerStyle(.segmented)
                        HStack {
                            TextField(percent ? "1〜100" : "値引き額", text: $amount).keyboardType(.staffDigits)
                            Text(percent ? "%" : "円")
                        }
                        TextField("理由（任意）", text: $reason)
                    }
                    if (counter.manualDiscount ?? 0) > 0 {
                        Button("手動の値引きを外す", role: .destructive) { Task { await save(remove: true) } }
                    }
                } else if error == nil { ProgressView() }
                if let error { Notice(error) { Task { await load() } } }
            }
            .disabled(working)
            .navigationTitle("値引き").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { CancelButton().disabled(working) }
                ToolbarItem(placement: .confirmationAction) {
                    Button("適用") { Task { await save(remove: false) } }.keyboardShortcut(.return, modifiers: .command)
                        .disabled(working || amount.trimmed.isEmpty || counter == nil)
                }
            }
            .interactiveDismissDisabled(working)
            .task { await load() }
        }
    }

    private func load() async {
        do {
            counter = try await board.client.get("/v1/orders/\(order.id)/counter")
            error = nil
        } catch { self.error = message(for: error) }
    }

    private func save(remove: Bool) async {
        guard let counter, !working else { return }
        working = true
        defer { working = false }
        do {
            let body = try Discount(counter: counter, text: remove ? nil : amount, percent: percent, reason: reason)
            let _: Empty = try await board.client.send("POST", "/v1/orders/\(order.id)/counter-discount", body)
            dismiss()
            await board.refreshAfterEdit(order.id)
        } catch { self.error = message(for: error) }
    }
}

struct AmendView: View {
    let order: Order
    @EnvironmentObject private var board: LiveBoard
    @Environment(\.dismiss) private var dismiss
    @State private var counter: Counter?
    @State private var lines: [Counter.Line] = []
    @State private var additions = OrderDraft()
    @FocusState private var searchFocused: Bool
    @State private var table = ""
    @State private var choosing = false
    @State private var loading = false
    @State private var working = false
    @State private var uncertainFollowUp = false
    @State private var retry: Amendment?
    @State private var preview: Counter?
    private var needsPreview: Bool {
        counter?.registeredDiscount != nil && counter?.paid == false && !cancelling && preview == nil
    }
    @State private var error: String?
    @State private var confirmCancel = false

    private var cancelling: Bool { !lines.isEmpty && lines.allSatisfy { $0.quantity == 0 } && additions.lines.isEmpty }
    private var locked: Bool { working || retry != nil || uncertainFollowUp }
    private var valid: Bool {
        guard let counter, !working, !uncertainFollowUp else { return false }
        if counter.paid { return !additions.lines.isEmpty }
        return (lines != counter.items || !additions.lines.isEmpty) && !(cancelling && counter.status == "picked_up")
    }

    var body: some View {
        StaffNavigation {
            Form {
                if let counter {
                    existingLines(counter).disabled(locked)
                    addedLines.disabled(locked)
                    if cancelling && counter.status == "picked_up" { Notice("お渡し済みの注文は 1 品以上残してください。") }
                } else if error == nil { ProgressView() }
                if let error { Notice(error, retry: counter == nil ? { Task { await load() } } : nil) }
            }
            .safeAreaInset(edge: .bottom) {
                if let counter, !uncertainFollowUp {
                    let label = retry != nil ? "同じ内容で再送" : counter.paid ? "追加注文を送る" : cancelling ? "注文を取り消す" : needsPreview ? "割引後の金額を確認" : "訂正を保存"
                    VStack {
                        if let preview, let name = counter.registeredDiscount?.rule.name {
                            let amount = (preview.discount ?? 0) / 1_000_000
                            Text("\(name)　\(yen((counter.discount ?? 0) / 1_000_000)) → \(amount == 0 ? "適用解除" : yen(amount))")
                            Text("合計 \(yen(counter.total / 1_000_000)) → \(yen(preview.total / 1_000_000))").bold()
                        }
                        PrimaryButton(label, working: working, role: cancelling ? .destructive : nil) {
                            if cancelling && retry == nil { confirmCancel = true }
                            else { Task { await save() } }
                        }
                        .keyboardShortcut(.return, modifiers: .command)
                        .disabled(!valid)
                        .confirmationDialog("\(order.reference) の注文を取り消しますか？", isPresented: $confirmCancel, titleVisibility: .visible) {
                            Button("注文を取り消す", role: .destructive) { Task { await save() } }
                            Button("キャンセル", role: .cancel) {}
                        }
                    }.padding().background(.regularMaterial)
                }
            }
            .onChange(of: lines) { _ in preview = nil }
            .onChange(of: additions.lines) { _ in preview = nil }
            .navigationTitle("注文の修正・追加")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { CloseButton().disabled(working) } }
            .interactiveDismissDisabled(working)
            .task { await load() }
            .sheet(isPresented: $choosing) {
                StaffNavigation {
                    ProductPicker(draft: $additions, loading: $loading, searchFocused: $searchFocused,
                                  onlyOrderable: true, onAdd: {})
                        .navigationTitle("メニューを追加").navigationBarTitleDisplayMode(.inline)
                        .toolbar { ToolbarItem(placement: .confirmationAction) {
                            Button("完了") { choosing = false }.disabled(loading)
                        }}
                        .interactiveDismissDisabled(loading)
                }
            }
        }
    }

    private func existingLines(_ counter: Counter) -> some View {
        Section {
            ForEach(lines.indices, id: \.self) { index in
                let item = lines[index]
                let original = counter.items[index].quantity
                QuantityRow(name: item.name, quantity: item.quantity,
                            detail: item.quantity == 0 ? "削除します" : original == item.quantity ? "元の数量 \(original)" : "\(original) → \(item.quantity)",
                            locked: counter.paid) { delta in
                    lines[index].quantity += delta
                }
            }
        } header: { Text(order.destination + "　" + order.reference) }
        footer: {
            if counter.paid { Text("会計済みのため、追加分のみを同じテーブルの新しい注文として送ります。") }
        }
    }

    private var addedLines: some View {
        Section("追加") {
            ForEach(additions.lines) { item in
                QuantityRow(name: item.name, options: item.choiceNames, quantity: item.quantity, detail: yen(item.total)) {
                    additions.change(item.id, by: $0)
                }
            }
            Button { choosing = true } label: { Label("メニューを追加", systemImage: "plus") }
        }
    }

    private func load() async {
        do {
            let result: Counter = try await board.client.get("/v1/orders/\(order.id)/counter")
            if result.paid {
                let details: OrderDetails = try await board.client.get("/v1/orders/\(order.id)/details")
                table = details.tableNumber ?? ""
            }
            counter = result
            lines = result.items
            error = nil
        } catch { self.error = message(for: error) }
    }

    private func save() async {
        guard let counter, valid else { return }
        working = true
        defer { working = false }
        do {
            if counter.paid {
                additions.details.table = table
                let body = PlaceOrder(additions, store: counter.storeId?.nonBlank ?? order.storeId)
                let next: Order = try await board.client.send("POST", "/v1/orders", body)
                board.accept(next, awaitingPositions: true)
            } else if cancelling {
                try await board.client.cancelUnpaidOrder(order.id, original: counter)
            } else {
                var body = try retry ?? Amendment(counter: counter, edited: lines, added: additions.lines)
                if counter.registeredDiscount != nil && retry == nil {
                    error = nil
                    body.discountReview = try Amendment.Review(confirmed: preview)
                    if preview == nil {
                        let result: Counter = try await board.client.send("POST", "/v1/orders/\(order.id)/amend", body)
                        _ = try Amendment.Review(confirmed: result)
                        preview = result
                        return
                    }
                }
                retry = body
                let _: Empty = try await board.client.send("POST", "/v1/orders/\(order.id)/amend", body)
            }
            dismiss()
            await board.refreshAfterEdit(order.id)
        } catch {
            if cancelling && CafeError.uncertain(error) {
                uncertainFollowUp = true
                self.error = "取消結果を確認できません。閉じて注文履歴を確認してください。"
                await board.refreshAfterEdit(order.id)
            } else if (counter.paid || retry != nil) && CafeError.uncertain(error) {
                uncertainFollowUp = counter.paid
                self.error = counter.paid
                    ? "送信結果を確認できません。閉じて注文ボードで追加分を確認してください。"
                    : "保存結果を確認できません。同じ内容で再送できます。"
            } else {
                retry = nil
                preview = nil
                self.error = message(for: error)
            }
        }
    }
}
