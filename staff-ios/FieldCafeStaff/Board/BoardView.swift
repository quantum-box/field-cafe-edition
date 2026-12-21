import SwiftUI

struct BoardView: View {
    let split: Bool
    @EnvironmentObject private var board: LiveBoard
    @State private var finished = false
    @State private var settings = false

    var body: some View {
        VStack(spacing: 0) {
            StorePicker()
            if split {
                if let id = board.selectedID, let ticket = Order.ticket(containing: id, in: board.visible) {
                    ScrollViewReader { scroll in
                        ScrollView {
                            VStack(alignment: .leading, spacing: 20) {
                                ForEach(ticket) { order in
                                    VStack(alignment: .leading, spacing: 10) {
                                        if order.id != ticket.first?.id {
                                            Divider()
                                            Text("追加注文").font(.headline).foregroundStyle(.secondary)
                                        }
                                        OrderContent(order: order, showDate: true)
                                    }
                                    .id(order.id)
                                }
                            }.padding()
                        }
                        .onAppear { scroll.scrollTo(id, anchor: .top) }
                        .onChange(of: id) { scroll.scrollTo($0, anchor: .top) }
                    }
                    .frame(maxWidth: 720)
                } else {
                    EmptyState(icon: "list.bullet.rectangle", title: "注文を選択",
                               detail: "左の注文を選ぶと、内容の確認や会計ができます。")
                        .frame(maxHeight: .infinity)
                }
            } else {
                compact
            }
        }
        .toolbar {
            ToolbarItem(placement: .navigationBarTrailing) {
                Button { settings = true } label: { Image(systemName: "slider.horizontal.3") }
                    .accessibilityLabel("注文ボードの設定")
            }
        }
        .sheet(isPresented: $settings) { BoardSettingsSheet() }
        .onAppear {
            if split, board.selectedID == nil { board.selectedID = Order.tickets(board.visible).first?.first?.id }
        }
        .onChange(of: board.visible.map(\.id)) { _ in
            // If the selected ticket disappears, never put another order's controls under a staff member's finger.
            if split && board.selectedID == nil { board.selectedID = Order.tickets(board.visible).first?.first?.id }
        }
    }

    private var compact: some View {
        let visible = board.visible
        let open = visible.filter(\.open)
        let orders = finished ? visible.filter { !$0.open } : open
        return VStack(spacing: 8) {
            Picker("表示する注文", selection: $finished) {
                Text("進行中 \(open.count) 件").tag(false)
                Text("今日のお渡し済み").tag(true)
            }
            .pickerStyle(.segmented).padding(.horizontal)
            SyncStatus()
            List {
                if let notice = board.boardError {
                    Notice(notice) { Task { await board.reload(forceTotals: true) } }
                }
                if orders.isEmpty, board.boardError == nil {
                    if !board.loaded { ProgressView().frame(maxWidth: .infinity) }
                    else {
                        EmptyState(icon: "checkmark.circle",
                                   title: finished ? "今日のお渡しはまだありません" : "進行中の注文はありません")
                        .listRowBackground(Color.clear)
                    }
                }
                ForEach(Order.tickets(orders), id: \.first?.id) { group in
                    Section {
                        ForEach(group) { order in
                            if order.id != group.first?.id {
                                Text("追加注文").font(.subheadline.bold()).foregroundStyle(.secondary)
                            }
                            OrderContent(order: order).padding(.vertical, 6)
                        }
                    }
                }
            }
            .listStyle(.insetGrouped)
            .refreshable { await board.reload(forceTotals: true) }
        }
    }
}

private struct BoardSettingsSheet: View {
    var body: some View {
        StaffNavigation {
            StageEditor().toolbar { ToolbarItem(placement: .cancellationAction) { CancelButton() } }
        }
    }
}

private struct SyncStatus: View {
    @EnvironmentObject private var board: LiveBoard
    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: "arrow.triangle.2.circlepath")
            if board.syncingCount > 0 {
                Text("注文 \(board.syncingCount) 件を同期中")
            } else {
                Text(board.live ? "リアルタイム更新中" : "5 秒ごとに自動更新")
                if let updated = board.updated { Text("· \(Japan.clock(updated)) 更新").monospacedDigit() }
            }
        }.foregroundStyle(.secondary).font(.caption)
    }
}

struct OrderRail: View {
    let open: (String) -> Void
    @State private var settings = false
    @EnvironmentObject private var board: LiveBoard

    var body: some View {
        let orders = board.visible
        VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    StorePicker()
                    Spacer()
                    Button { settings = true } label: {
                        Label("設定", systemImage: "slider.horizontal.3").font(.subheadline)
                            .frame(minHeight: 40)
                    }.accessibilityLabel("左の注文一覧の設定")
                }
                HStack(alignment: .firstTextBaseline) {
                    Text("今日 \(orders.count) 件").font(.headline)
                    Spacer()
                    Text("未会計 \(orders.filter { !$0.paid }.count) 件")
                        .foregroundStyle(.secondary).font(.subheadline)
                }
                Text("進行中 \(orders.filter(\.open).count) 件").font(.subheadline.weight(.medium))
                SyncStatus()
                if let error = board.boardError { Notice(error) { Task { await board.reload() } } }
            }.padding(14)
            Divider()
            ScrollView {
                LazyVStack(spacing: 10) {
                    if orders.isEmpty {
                        if board.loaded { EmptyState(icon: "tray", title: "注文はありません") }
                        else { ProgressView().padding() }
                    }
                    ForEach(Order.tickets(orders), id: \.first?.id) { group in
                        VStack(spacing: 0) {
                            ForEach(group) { order in
                                if order.id != group.first?.id { Divider() }
                                railButton(order, added: order.id != group.first?.id)
                            }
                        }
                        .background(Color(uiColor: .secondarySystemGroupedBackground))
                        .clipShape(RoundedRectangle(cornerRadius: 12))
                        .overlay {
                            let selected = group.contains { $0.id == board.selectedID }
                            RoundedRectangle(cornerRadius: 12)
                                .strokeBorder(selected ? Color.accentColor : Color(uiColor: .separator), lineWidth: selected ? 2 : 0.5)
                        }
                    }
                }.padding(10)
            }
            if let totals = board.totals, !board.settings.visibleSummaries.isEmpty {
                Divider()
                TodayTotals(totals: totals, keys: board.settings.visibleSummaries).padding(14)
            }
        }.background(Color(uiColor: .systemGroupedBackground))
        .sheet(isPresented: $settings) { BoardSettingsSheet() }
    }

    private func railButton(_ order: Order, added: Bool) -> some View {
        Button { open(order.id) } label: {
            VStack(alignment: .leading, spacing: 5) {
                if added { Text("追加注文").font(.caption.bold()) }
                HStack(alignment: .firstTextBaseline) {
                    Text(order.destination).font(.headline).lineLimit(2)
                    Spacer(minLength: 0)
                    StageLabel(order: order)
                }
                let guests = order.guestCount.flatMap { $0 > 0 ? "\($0) 名" : nil }
                Text([order.reference, order.date.map(Japan.clock), guests, yen(order.totalAmount)]
                    .compactMap { $0 }.joined(separator: " · "))
                    .font(.caption).foregroundStyle(.secondary).monospacedDigit()
                ForEach(Array(order.items.prefix(4).enumerated()), id: \.offset) { _, item in
                    let served = order.isServed(item)
                    HStack(alignment: .firstTextBaseline) {
                        Label(item.title, systemImage: served ? "checkmark.square.fill" : "square")
                            .font(.subheadline).lineLimit(2)
                            .foregroundStyle(served ? Color.secondary : Color.primary)
                        if let progress = order.progress(for: item) {
                            Spacer(minLength: 4)
                            Text(progress).monospacedDigit().font(.caption.bold()).fixedSize()
                        }
                    }
                }
                if order.items.count > 4 { Text("ほか \(order.items.count - 4) 品").font(.caption) }
                if let memo = order.railMemo { Label(memo, systemImage: "note.text").font(.caption).lineLimit(2) }
                if order.paid {
                    Label(order.paymentLabel, systemImage: "checkmark.circle.fill").font(.caption)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            .multilineTextAlignment(.leading)
            .padding(12).frame(maxWidth: .infinity, alignment: .leading)
            .opacity(order.paid ? 0.65 : 1)
            .background(order.id == board.selectedID ? Color.accentColor.opacity(0.08) : Color.clear)
            .contentShape(Rectangle())
        }.buttonStyle(.plain)
    }
}

private struct TodayTotals: View {
    let totals: DaySummary
    let keys: [String]

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top) {
                if keys.contains("orders") { metric("注文数", "\(totals.orderCount) 件") }
                if keys.contains("guests") { metric("客数", totals.guestCount > 0 ? "\(totals.guestCount) 名" : "—") }
                if keys.contains("sales") { metric("金額", yen(totals.orderTotal / 1_000_000)) }
            }
            if keys.contains("methods") {
                Text(totals.breakdown().joined(separator: " · ")).font(.caption).foregroundStyle(.secondary)
            }
        }
    }

    private func metric(_ label: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(label).font(.caption).foregroundStyle(.secondary)
            Text(value).font(.subheadline.bold()).monospacedDigit().lineLimit(1).minimumScaleFactor(0.75)
        }.frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct StageLabel: View {
    let order: Order
    @EnvironmentObject private var board: LiveBoard

    private var color: Color {
        switch order.status {
        case "placed": return .red
        case "confirmed": return .orange
        case "ready": return .green
        case "picked_up" where !order.lateItems: return .green
        case "cancelled": return .secondary
        default: return .accentColor
        }
    }

    var body: some View {
        HStack(spacing: 4) {
            if board.syncing(order.id) {
                Image(systemName: "arrow.triangle.2.circlepath")
                    .accessibilityLabel("同期中").font(.caption)
            }
            Text(board.settings.label(for: order)).font(.subheadline.weight(.semibold))
                .lineLimit(1).minimumScaleFactor(0.75)
        }.foregroundStyle(color)
    }
}
