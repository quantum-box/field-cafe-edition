import SwiftUI

struct OrderContent: View {
    enum Editor: String, Identifiable { case guest, amend, discount; var id: String { rawValue } }

    let order: Order
    var showDate = false
    @EnvironmentObject private var board: LiveBoard
    @EnvironmentObject private var catalog: Catalog
    @State private var editing: Editor?
    @State private var paying = false
    @State private var voiding = false

    private var recordingPayment: Bool { board.paying.contains(order.id) }
    private var syncing: Bool { board.syncing(order.id) }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            header
            Divider()
            if order.servingUnavailable == true {
                Notice("提供状況を読み直しています。チェックは読み込み後にできます。")
            }
            lines
            if !order.cancelled {
                actions
                Divider()
            }
            payments
            if !order.cancelled { adjustments }
        }
        .disabled(recordingPayment)
        .sheet(item: $editing) { editor in
            switch editor {
            case .guest: OrderDetailsView(order: order)
            case .amend: AmendView(order: order)
            case .discount: DiscountView(order: order)
            }
        }
        .buttonStyle(.borderless)
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline) {
                Text(order.destination).font(.title3.bold())
                Spacer()
                StageLabel(order: order)
            }
            HStack {
                Text(order.reference).font(.subheadline.weight(.semibold))
                if let date = order.date { Text(showDate ? Japan.timestamp(date) : Japan.clock(date)) }
                if let count = order.guestCount, count > 0 { Text("\(count) 名") }
            }.font(.footnote).foregroundStyle(.secondary)
            if showDate, order.tableNumber?.nonBlank != nil, let name = order.customerName?.nonBlank {
                Text("\(name) 様").font(.subheadline)
            }
            if recordingPayment {
                Label(order.paid ? "会計の取消を確認中" : "会計を確認中", systemImage: "clock")
                    .font(.caption).foregroundStyle(.secondary)
            }
        }
    }

    private var lines: some View {
        VStack(alignment: .leading, spacing: 2) {
            let groups = order.groupedItems(board.settings, categories: catalog.productCategories)
            ForEach(groups.indices, id: \.self) { index in
                let group = groups[index]
                if !group.id.isEmpty {
                    Text(group.id).font(.subheadline.bold()).foregroundStyle(.secondary).padding(.top, 4)
                }
                ForEach(group.items.indices, id: \.self) { row in line(group.items[row]) }
            }
            if let note = order.commonMemo { memo(note) }
        }
    }

    @ViewBuilder private func line(_ item: Order.Item) -> some View {
        if order.parts(for: item).isEmpty {
            single(item)
        } else {
            ServingLines(order: order, item: item, showAmount: showDate)
            if order.commonMemo == nil, let note = item.note?.nonBlank { memo(note) }
        }
    }

    private func single(_ item: Order.Item) -> some View {
        let served = order.isServed(item)
        return Button {
            board.toggle(item, on: order)
        } label: {
            HStack(alignment: .top, spacing: 10) {
                if !item.itemId.isEmpty && !order.cancelled {
                    Image(systemName: served ? "checkmark.square.fill" : "square")
                        .font(.title2).foregroundStyle(served ? Color.secondary : Color.accentColor)
                }
                VStack(alignment: .leading, spacing: 5) {
                    Text(item.title).font(.body.weight(.medium))
                    ForEach(item.options.indices, id: \.self) { index in
                        Text("＋ \(item.options[index])").font(.subheadline)
                    }
                    if order.commonMemo == nil, let note = item.note?.nonBlank { memo(note) }
                }.foregroundStyle(served ? Color.secondary : Color.primary)
                Spacer(minLength: 4)
                if showDate { Text(yen(item.amount)).font(.subheadline).foregroundStyle(.secondary) }
            }
            .padding(.vertical, 6).frame(minHeight: 44).multilineTextAlignment(.leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!order.canCheck(item, completing: board.completing(order.id)))
        .accessibilityValue(served ? "提供済み" : "未提供")
        .accessibilityHint(served ? "提供済みを取り消す" : "提供済みにする")
    }

    private func memo(_ text: String) -> some View {
        Label(text, systemImage: "note.text").font(.subheadline).padding(.vertical, 4)
    }

    @ViewBuilder private var actions: some View {
        if let next = board.settings.step(for: order, back: false) {
            let waiting = next.status == "picked_up" && !order.allServed
            if waiting, let remaining = order.remainingToServe {
                Text(remaining == 0 ? "提供状況を保存しています" : "あと\(remaining)品をチェックするとお渡し完了")
                    .font(.subheadline.weight(.medium))
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: .infinity, minHeight: 32)
                    .accessibilityIdentifier("serving.remaining")
            } else {
                PrimaryButton(waiting ? "全品をチェックするとお渡し完了" : "「\(next.label)」にする") {
                    board.advance(order)
                }.disabled(waiting)
            }
        }
        if let previous = board.settings.step(for: order, back: true) {
            Button { board.advance(order, back: true) } label: {
                Label("「\(previous.label)」に戻す", systemImage: "arrow.uturn.backward")
                    .font(.subheadline).frame(maxWidth: .infinity, minHeight: 36)
            }
            .disabled(board.completing(order.id))
        }
    }

    private var payments: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let discount = order.discountAmount, discount > 0 {
                Text("小計 \(yen(order.totalAmount + discount)) − \(order.counterDiscountName ?? "値引き") \(yen(discount))")
                    .font(.subheadline).foregroundStyle(.secondary)
            }
            HStack {
                Text(yen(order.totalAmount)).font(.title3.bold()).monospacedDigit()
                Spacer()
                if order.canPay {
                    if order.counterDiscountName == nil {
                        Button("値引き") { editing = .discount }.buttonStyle(.bordered).disabled(syncing)
                    }
                    Button("会計") { paying = true }.buttonStyle(.borderedProminent)
                        .confirmationDialog("\(order.destination)　\(yen(order.totalAmount)) の会計",
                                            isPresented: $paying, titleVisibility: .visible) {
                            ForEach(["cash", "card", "qr"], id: \.self) { method in
                                Button(paymentName(method)) { board.pay(order, method: method) }
                            }
                            Button("キャンセル", role: .cancel) {}
                        }
                } else if order.paid && !order.cancelled {
                    Label(order.paymentLabel, systemImage: "checkmark.circle.fill")
                        .foregroundStyle(.green).font(.subheadline.bold())
                }
            }
            if order.paid && !order.cancelled {
                Button("会計を取り消す", role: .destructive) { voiding = true }
                    .font(.subheadline).frame(minHeight: 36)
                    .confirmationDialog("\(order.reference) を未会計に戻しますか？", isPresented: $voiding, titleVisibility: .visible) {
                        Button("未会計に戻す", role: .destructive) { board.pay(order, method: nil) }
                        Button("キャンセル", role: .cancel) {}
                    }
            }
        }
    }

    private var adjustments: some View {
        VStack(spacing: 6) {
            if order.canAmend {
                Button { editing = .amend } label: {
                    Label("注文の修正・追加", systemImage: "square.and.pencil")
                        .frame(maxWidth: .infinity, minHeight: 30)
                }.disabled(syncing)
            }
            Button { editing = .guest } label: {
                Label("テーブル番号・客層・メモ", systemImage: "person.2")
                    .frame(maxWidth: .infinity, minHeight: 30)
            }.disabled(board.savingDetails(order.id))
        }
        .font(.subheadline.weight(.medium))
        .buttonStyle(.bordered)
    }
}

struct HistoryView: View {
    @EnvironmentObject private var board: LiveBoard
    @State private var query = ""

    private var sections: [MenuSection<Order>] {
        let list = board.visibleHistory.filter { order in
            order.matchesHistory(query, settings: board.settings)
        }
        let groups = Dictionary(grouping: list) { $0.date.map { Japan.day($0) } ?? "日付未設定" }
        return groups.keys.sorted(by: >).map { MenuSection(id: $0, items: groups[$0] ?? []) }
    }

    var body: some View {
        VStack(spacing: 0) {
            StorePicker()
            List {
                let sections = self.sections
                if let error = board.historyError { Notice(error) { Task { await refresh() } } }
                if board.loadingHistory && board.history.isEmpty { ProgressView().frame(maxWidth: .infinity) }
                else if sections.isEmpty && board.historyError == nil {
                    EmptyState(icon: "clock", title: "該当する注文がありません").listRowSeparator(.hidden)
                }
                ForEach(sections) { section in
                    Section(section.items.first?.date.map(Japan.dayLabel) ?? section.id) {
                        ForEach(section.items) { order in
                            NavigationLink {
                                HistoryDetail(order: order)
                            } label: {
                                VStack(alignment: .leading, spacing: 6) {
                                    HStack {
                                        Text(order.destination).font(.headline)
                                        Spacer()
                                        StageLabel(order: order)
                                    }
                                    HStack {
                                        Text(order.reference)
                                        Text(order.date.map(Japan.clock) ?? "")
                                        Spacer()
                                        Text(yen(order.totalAmount)).monospacedDigit()
                                    }
                                    .font(.subheadline).foregroundStyle(.secondary)
                                }.padding(.vertical, 4)
                            }
                            .accessibilityIdentifier("history.order")
                        }
                    }
                }
            }.listStyle(.plain)
            .refreshable { await refresh() }
        }
        .searchable(text: $query, prompt: "テーブル・注文番号・商品・金額で検索")
        .task { await refresh() }
    }

    private func refresh() async {
        async let settings: Void = board.loadSettings()
        await board.loadHistory()
        await settings
    }
}

private struct HistoryDetail: View {
    let order: Order
    @EnvironmentObject private var board: LiveBoard

    var body: some View {
        ScrollView {
            let current = board.find(order.id) ?? order
            VStack(alignment: .leading, spacing: 12) {
                OrderContent(order: current, showDate: true)
                if !current.paid || current.cancelled || current.updatedAt != nil { Divider() }
                if !current.paid || current.cancelled {
                    ValueRow("支払い", current.paymentLabel)
                }
                if let updated = current.updatedAt.flatMap(Japan.date) {
                    ValueRow("更新", Japan.timestamp(updated))
                }
            }.padding()
        }
        .navigationTitle("注文の詳細")
        .task { await board.refreshOrder(order.id) }
    }
}
