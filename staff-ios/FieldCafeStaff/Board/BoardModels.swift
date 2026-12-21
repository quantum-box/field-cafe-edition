import Foundation

struct Store: Identifiable, Codable, Equatable {
    let id: String
    let name: String

    var displayName: String { name.nonBlank.flatMap { $0 == id ? nil : $0 } ?? "名称未設定" }

    static func current(in stores: [Store], selection: String?) -> Store? {
        stores.count == 1 ? stores.first : stores.first { $0.id == selection }
    }
}

struct Orders: Decodable { let orders: [Order] }

struct Order: Codable, Identifiable, Equatable {
    struct Item: Codable, Equatable {
        let itemId: String
        let productId: String
        let name: String
        let quantity: Int
        let amount: Int
        let variantName: String?
        let options: [String]
        var note: String?

        var title: String {
            let kind = variantName?.nonBlank.map { "（\($0)）" } ?? ""
            return "\(name)\(kind) × \(quantity)"
        }
    }

    let orderId: String
    let orderNumber: String
    var status: String
    var paymentStatus: String
    let channel: String?
    var tableNumber: String?
    let customerName: String?
    var storeId: String?
    let totalAmount: Int
    let discountAmount: Int?
    let placedAt: String
    var updatedAt: String?
    var items: [Item]
    var boardStageId: String?
    var servedItemIds: [String]
    var servingParts: [String: [ServingPart]]?
    var servingUnavailable: Bool?
    var guestCount: Int?
    var counterPaymentMethod: String?
    var counterDiscountName: String?

    var id: String { orderId }
    var date: Date? { Japan.date(placedAt) }
    var destination: String {
        if let table = tableNumber?.nonBlank { return "テーブル \(table)" }
        if let customer = customerName?.nonBlank { return "\(customer) 様" }
        return "お持ち帰り"
    }
    var reference: String { orderNumber.isEmpty || orderNumber == orderId ? "注文" : "#\(orderNumber)" }
    var paid: Bool { paymentStatus == "paid" }
    var paymentLabel: String {
        switch paymentStatus {
        case "paid":
            guard let method = counterPaymentMethod, ["cash", "card", "qr", "other"].contains(method) else { return "会計済み" }
            return "会計済み（\(paymentName(method))）"
        case "unpaid": return "未会計"
        case "refunded": return "返金済み"
        case "partial", "partially_paid": return "一部支払い"
        case "not_required": return "不要"
        case "payment_pending": return "支払い待ち"
        case "refund_pending": return "返金待ち"
        default: return "支払い確認中"
        }
    }
    var cancelled: Bool { status == "cancelled" }
    var canAmend: Bool { BoardStage.statuses.contains(status) }
    var canPay: Bool { paymentStatus == "unpaid" && !cancelled && status != "pending" }
    var allServed: Bool { servingUnavailable != true && !items.isEmpty && items.allSatisfy(isServed) }
    var lateItems: Bool {
        status == "picked_up" && items.contains { !$0.itemId.isEmpty && !isServed($0) }
    }
    var open: Bool { !["picked_up", "delivered", "completed", "cancelled"].contains(status) || lateItems }

    var commonMemo: String? {
        guard let memo = items.first?.note?.nonBlank, items.allSatisfy({ $0.note?.nonBlank == memo }) else { return nil }
        return memo
    }

    /// A newly added item can have no note. Keep the preview independent of the shared memo used for editing.
    var railMemo: String? {
        let notes = items.compactMap { $0.note?.nonBlank }
        guard let first = notes.first else { return nil }
        return notes.contains { $0 != first } ? "\(first) ほか" : first
    }

    func visible(in store: Store?) -> Bool {
        guard let store, let assigned = storeId?.nonBlank else { return true }
        return store.id == assigned
    }

    func groupedItems(_ settings: BoardSettings, categories: [String: String]) -> [MenuSection<Item>] {
        let groups = settings.groups ?? []
        guard !groups.isEmpty else { return [MenuSection(id: "", items: items)] }
        let lookup = Dictionary(grouping: items) { item in
            guard let category = categories[item.productId] else { return groups.count }
            return groups.firstIndex { $0.categories.contains(category) } ?? groups.count
        }
        return (0...groups.count).compactMap { index in
            guard let entries = lookup[index] else { return nil }
            return MenuSection(id: index == groups.count ? "その他" : groups[index].label, items: entries)
        }
    }

    static func ticket(containing id: String, in orders: [Order]) -> [Order]? {
        tickets(orders).first { $0.contains { $0.id == id } }
    }

    func matchesHistory(_ query: String, settings: BoardSettings) -> Bool {
        guard let query = query.nonBlank else { return true }
        let fields = [reference, destination, customerName ?? "", settings.label(for: self), paymentLabel,
                      yen(totalAmount), String(totalAmount), date.map(Japan.timestamp) ?? ""]
        return (fields + items.map(\.name)).joined(separator: " ").localizedCaseInsensitiveContains(query)
    }

    /// Only QR orders share a table ticket. Staff may send two independent checks to the same table.
    static func tickets(_ orders: [Order]) -> [[Order]] {
        struct Table: Hashable { let store: String?; let number: String }
        var tables: [Table: Int] = [:]
        var tickets: [[Order]] = []
        // Parse each timestamp once, even when a check redraws a full day's tickets.
        let newest = orders.filter { !$0.cancelled }.map { ($0, $0.date ?? .distantPast) }
            .sorted { $0.1 > $1.1 }
        for (order, _) in newest {
            if order.channel == "self", !order.paid, let number = order.tableNumber?.nonBlank {
                let key = Table(store: order.storeId, number: number)
                if let index = tables[key] {
                    tickets[index].insert(order, at: 0)
                    continue
                }
                tables[key] = tickets.count
            }
            tickets.append([order])
        }
        return tickets.sorted { $0.first?.paid == false && $1.first?.paid == true }
    }
}

struct BoardStage: Codable, Identifiable, Equatable {
    let id: String
    var label: String
    var status: String

    static let defaults = [
        BoardStage(id: "placed", label: "受付済み", status: "placed"),
        BoardStage(id: "confirmed", label: "確認済み", status: "confirmed"),
        BoardStage(id: "preparing", label: "準備中", status: "preparing"),
        BoardStage(id: "ready", label: "できあがり", status: "ready"),
        BoardStage(id: "picked_up", label: "お渡し済み", status: "picked_up")
    ]
    static let statuses = defaults.map(\.status)
    var rank: Int { Self.statuses.firstIndex(of: status) ?? -1 }
}

struct BoardSettings: Codable, Equatable {
    struct Group: Codable, Equatable { let label: String; let categories: [String] }
    struct Update: Codable {
        let stages: [BoardStage]
        let summaryItems: [String]
        let servingChecklists: [String: ServingChecklist]?
        let expectedRevision: Int
    }

    var stages: [BoardStage]
    var groups: [Group]?
    var summaryItems: [String]?
    var servingChecklists: [String: ServingChecklist]?
    var revision: Int

    static let defaults = BoardSettings(stages: BoardStage.defaults, revision: 0)
    static let summaries = ["orders", "guests", "sales", "methods"]
    var visibleSummaries: [String] { summaryItems ?? Self.summaries }

    func index(for order: Order) -> Int? {
        guard let rank = BoardStage.statuses.firstIndex(of: order.status), !stages.isEmpty else { return nil }
        return stages.firstIndex { $0.id == order.boardStageId && $0.status == order.status }
            ?? stages.firstIndex { $0.status == order.status }
            ?? stages.lastIndex { $0.rank < rank }
            ?? 0
    }

    func label(for order: Order) -> String {
        if let index = index(for: order) {
            return stages[index].label + (order.lateItems ? "・追加あり" : "")
        }
        switch order.status {
        case "pending", "payment_pending": return "支払い待ち"
        case "cancelled": return "取消済み"
        case "delivered", "completed": return "完了"
        default: return "確認中"
        }
    }

    func step(for order: Order, back: Bool) -> BoardStage? {
        guard let index = index(for: order) else { return nil }
        if back && order.status == "picked_up" && order.paymentStatus != "unpaid" { return nil }
        let next = index + (back ? -1 : 1)
        return stages.indices.contains(next) ? stages[next] : nil
    }

    func validated() throws -> Update {
        guard (2...10).contains(stages.count), stages.first?.status == "placed", stages.last?.status == "picked_up",
              !stages.dropLast().contains(where: { $0.status == "picked_up" }) else {
            throw CafeError.input("受付済みで始まり、お渡し済みで終わる 2〜10 段階にしてください。")
        }
        guard stages.map(\.rank) == stages.map(\.rank).sorted(), Set(stages.map(\.id)).count == stages.count
        else { throw CafeError.input("段階は注文が進む順に並べてください。") }
        let trimmed = try stages.map { stage in
            guard (1...20).contains(stage.label.trimmed.unicodeScalars.count)
            else { throw CafeError.input("段階の名前は 1〜20 文字にしてください。") }
            return BoardStage(id: stage.id, label: stage.label.trimmed, status: stage.status)
        }
        guard (servingChecklists?.count ?? 0) <= 500 else {
            throw CafeError.input("提供チェックを設定できるメニューは 500 件までです。")
        }
        let checks = try servingChecklists?.mapValues { try $0.validated() }
        return Update(stages: trimmed, summaryItems: Self.summaries.filter(visibleSummaries.contains),
                      servingChecklists: checks, expectedRevision: revision)
    }
}

struct DaySummary: Codable {
    struct Totals: Codable { let net: Int }
    let orderCount: Int
    let guestCount: Int
    let orderTotal: Int
    let byMethod: [String: Totals]?

    func breakdown() -> [String] {
        guard let byMethod else { return [] }
        return ["cash", "card", "qr", "other"].compactMap { code in
            let amount = (byMethod[code]?.net ?? 0) / 1_000_000
            guard code != "other" || amount != 0 else { return nil }
            return "\(paymentName(code)) \(yen(amount))"
        }
    }
}

func paymentName(_ method: String?) -> String {
    switch method {
    case "cash": return "現金"
    case "card": return "クレジット"
    case "qr": return "コード"
    case "other": return "その他"
    default: return "会計済み"
    }
}

struct OrderNotifications {
    private var seen: [String: Set<String>] = [:]
    private var initialized = false

    mutating func update(_ orders: [Order]) -> Bool {
        var changed = false
        for order in orders where !order.cancelled {
            let items = Set(order.items.map(\.itemId).filter { !$0.isEmpty })
            if let known = seen[order.id] { changed = changed || !items.isSubset(of: known) }
            else { changed = changed || order.status == "placed" || order.lateItems }
            seen[order.id, default: []].formUnion(items)
        }
        defer { initialized = true }
        return initialized && changed
    }
}
