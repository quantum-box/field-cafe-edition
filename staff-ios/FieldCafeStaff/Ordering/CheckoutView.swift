import SwiftUI

struct CheckoutView: View {
    @EnvironmentObject private var pad: OrderPad
    @EnvironmentObject private var board: LiveBoard
    @Environment(\.dismiss) private var dismiss
    @State private var confirmClear = false

    var body: some View {
        StaffNavigation {
            Form {
                if board.stores.count > 1 { Section { StorePicker() }.disabled(pad.sending) }
                if pad.draft.awaitingConfirmation && !pad.sending {
                    Section {
                        Notice("送信結果を確認できませんでした。注文ボードや履歴で同じ注文を確認してください。")
                        Button("ボードを確認して未受付だった") { pad.draft.awaitingConfirmation = false }
                        Button("受付済みのため入力を消す", role: .destructive) { confirmClear = true }
                    }
                }
                Section("注文内容") {
                    ForEach(pad.draft.lines) { item in
                        let eligible = pad.applied.map { pad.discounts?.matches(item, rule: $0.rule) == true } ?? false
                        QuantityRow(name: item.name, options: item.choiceNames + (eligible ? ["割引対象"] : []), quantity: item.quantity,
                                    detail: yen(item.total)) { delta in
                            pad.draft.change(item.id, by: delta)
                        }
                    }
                    if let quote = pad.applied {
                        ValueRow("小計", yen(pad.draft.total))
                        ValueRow(quote.rule.name, yen(-quote.amount))
                    } else if pad.draft.discount != nil {
                        Notice("割引を確認できません。読み直すか外してください。") {
                            Task { try? await pad.loadDiscounts(store: board.store?.id) }
                        }
                    }
                    if pad.draft.discount != nil {
                        Button("割引を外す") { pad.draft.discount = nil }
                    }
                    if let notice = pad.discountNotice { Notice(notice) }
                    ValueRow("合計 \(pad.draft.quantity) 点", yen(pad.payable)).font(.headline)
                }.disabled(pad.draft.awaitingConfirmation)
                GuestForm(details: $pad.draft.details)
                    .disabled(pad.draft.awaitingConfirmation)
                if !pad.draft.awaitingConfirmation {
                    Button("入力をクリア", role: .destructive) { confirmClear = true }
                }
            }
            .safeAreaInset(edge: .bottom) {
                VStack(spacing: 8) {
                    if let error = pad.error { Notice(error) }
                    PrimaryButton("注文を送信　\(yen(pad.payable))", working: pad.sending) {
                        Task {
                            if let order = await pad.submit(store: board.store, started: { dismiss() }) {
                                board.accept(order, awaitingPositions: true)
                                await board.reload(forceTotals: true)
                            }
                        }
                    }
                    .keyboardShortcut(.return, modifiers: .command)
                    .disabled((pad.draft.discount != nil && pad.applied == nil) || pad.draft.lines.isEmpty || !pad.draft.details.valid || pad.draft.awaitingConfirmation)
                }.padding().background(.regularMaterial)
            }
            .navigationTitle("注文の確認")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { CancelButton().disabled(pad.sending) } }
            .interactiveDismissDisabled(pad.sending)
            .confirmationDialog("入力中の注文を消しますか？", isPresented: $confirmClear, titleVisibility: .visible) {
                Button("入力を消す", role: .destructive) { pad.draft = OrderDraft(); pad.discountNotice = nil; dismiss() }
                Button("キャンセル", role: .cancel) {}
            }
        }
    }
}

struct QuantityRow: View {
    let name: String
    var options: [String] = []
    let quantity: Int
    let detail: String
    var locked = false
    let change: (Int) -> Void

    var body: some View {
        HStack(spacing: 4) {
            VStack(alignment: .leading, spacing: 3) {
                Text(name).font(.body.weight(.medium))
                ForEach(options.indices, id: \.self) { index in
                    Text(options[index]).font(.caption).foregroundStyle(.secondary)
                }
                Text(detail).font(.subheadline)
                    .foregroundStyle(quantity == 0 ? Color.red : Color.secondary)
            }
            Spacer(minLength: 0)
            if !locked { adjust(-1, icon: "minus.circle", label: "減らす").disabled(quantity <= 0) }
            Text("\(quantity)").font(.headline.monospacedDigit()).frame(minWidth: 24)
            if !locked { adjust(1, icon: "plus.circle", label: "増やす").disabled(quantity >= 99) }
        }
    }

    private func adjust(_ delta: Int, icon: String, label: String) -> some View {
        Button { change(delta) } label: { Image(systemName: icon).font(.title2).frame(width: 44, height: 44) }
            .buttonStyle(.borderless)
            .accessibilityLabel("\(name)を\(label)")
    }
}

struct GuestForm: View {
    @Binding var details: GuestDetails
    var differentMemos = false
    private let ages = [("child", "子ども"), ("10s", "10代"), ("20s", "20代"), ("30s", "30代"),
                        ("40s", "40代"), ("50s", "50代"), ("60plus", "60代〜")]

    var body: some View {
        Section {
            HStack {
                Text("テーブル")
                TextField("空欄はお持ち帰り", text: $details.table).multilineTextAlignment(.trailing)
            }
            if details.table.trimmed.unicodeScalars.count > 32 { Notice("テーブル番号は 32 文字までです。") }
            TextField("メモ（全商品に共通）", text: $details.note)
            if details.note.trimmed.unicodeScalars.count > 200 { Notice("メモは 200 文字までです。") }
        } header: { Text("テーブル番号・メモ") } footer: {
            Text(differentMemos ? "空欄なら品目別のメモが残ります。入力するとすべてのメモを置き換えます。" : "メモはすべての商品に付きます。")
        }
        Section("来店") {
            Picker("来店", selection: $details.visitType) {
                Text("未指定").tag(nil as String?)
                Text("新規").tag("new" as String?)
                Text("既存").tag("repeat" as String?)
            }.pickerStyle(.segmented)
        }

        Section {
            guestGroup("male", title: "男性")
            guestGroup("female", title: "女性")
            if details.count > 0 {
                Button("客層 \(details.count) 名をクリア") { details.guestCounts = [] }
            }
        } header: {
            Text("客層　\(details.count) 名")
        } footer: {
            Text("年代を押すと 1 名ずつ増えます。合計 99 名まで入力できます。")
        }
    }

    private func guestGroup(_ gender: String, title: String) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title).font(.subheadline).foregroundStyle(.secondary)
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 66), spacing: 6)], spacing: 6) {
                ForEach(ages, id: \.0) { age, label in
                    let count = details.guestCounts.first { $0.gender == gender && $0.ageBand == age }?.count ?? 0
                    Button {
                        details.change(gender: gender, age: age, by: 1)
                    } label: {
                        VStack(spacing: 2) {
                            Text(label).font(.caption).lineLimit(1)
                            Text("\(count)").font(.headline.monospacedDigit())
                        }
                        .frame(maxWidth: .infinity, minHeight: 50)
                        .background(count > 0 ? Color.accentColor.opacity(0.12) : Color(uiColor: .tertiarySystemFill),
                                    in: RoundedRectangle(cornerRadius: 8))
                    }
                    .buttonStyle(.borderless)
                    .accessibilityLabel("\(title) \(label) \(count) 名")
                    .disabled(details.count >= 99)
                }
            }
        }.padding(.vertical, 4)
    }
}
