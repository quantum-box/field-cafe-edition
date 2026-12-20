import Foundation

// Counter endpoints use 1,000,000 units per yen. The order list and discountYen use whole yen.
struct Counter: Decodable {
    struct Line: Decodable, Identifiable, Equatable {
        let itemId: String
        let name: String
        var quantity: Int
        var id: String { itemId }
    }
    let version: Int
    let total: Int
    let subtotal: Int?
    let discount: Int?
    let manualDiscount: Int?
    let storeId: String?
    let status: String
    let paymentStatus: String
    let items: [Line]

    var paid: Bool { paymentStatus != "unpaid" }
    var subtotalYen: Int { (subtotal ?? (total + (discount ?? 0))) / 1_000_000 }

    func payment(for order: Order, method: String?) throws -> Payment {
        guard order.totalAmount == total / 1_000_000,
              (method == nil && paymentStatus == "paid" && order.paid) ||
              (method != nil && !paid && order.canPay && status != "cancelled")
        else { throw CafeError.input("注文が変更されました。金額と会計状況をもう一度確認してください。") }
        return Payment(expectedVersion: version, reason: method == nil ? "スタッフ用アプリで会計を取り消し" : "スタッフ用アプリで会計",
                       amount: method == nil ? 0 : total, method: method)
    }
}

struct Payment: Encodable {
    let requestKey = "mobile-pay-" + UUID().uuidString
    let expectedVersion: Int
    let reason: String
    let amount: Int
    let method: String?
}

struct Discount: Encodable {
    let requestKey = "mobile-discount-" + UUID().uuidString
    let expectedVersion: Int
    let reason: String
    var discountYen: Int?
    var discountPercent: Int?

    init(counter: Counter, text: String?, percent: Bool, reason: String) throws {
        guard !counter.paid else { throw CafeError.input("会計前の注文だけ値引きできます。") }
        expectedVersion = counter.version
        self.reason = String((reason.nonBlank ?? "値引き").prefix(500))
        guard let text else { return } // No amount fields means remove just the manual discount.
        let raw = text.replacingOccurrences(of: "%", with: "").replacingOccurrences(of: "％", with: "")
        guard let value = wholeYen(raw), value > 0 else { throw CafeError.input("1 以上の整数を入力してください。") }
        if percent {
            guard value <= 100 else { throw CafeError.input("割合は 1〜100% で入力してください。") }
            discountPercent = value
        } else {
            guard value <= counter.subtotalYen else { throw CafeError.input("値引き額が小計を超えています。") }
            discountYen = value
        }
    }
}

struct Amendment: Encodable {
    struct Existing: Encodable { let itemId: String; let quantity: Int }
    let requestKey = "mobile-amend-" + UUID().uuidString
    let reason = "スタッフアプリで注文内容を訂正"
    let amount = 0
    let expectedVersion: Int
    let items: [Existing]
    let additions: [ItemInput]?

    init(counter: Counter, edited: [Counter.Line], added: [CartLine]) throws {
        guard !counter.paid, counter.items.map(\.id) == edited.map(\.id),
              edited.allSatisfy({ (0...99).contains($0.quantity) })
        else { throw CafeError.input("明細を読み直してください。") }
        guard counter.status != "picked_up" || !added.isEmpty || edited.contains(where: { $0.quantity > 0 })
        else { throw CafeError.input("お渡し済みの注文は 1 品以上残してください。") }
        expectedVersion = counter.version
        items = edited.map { Existing(itemId: $0.id, quantity: $0.quantity) }
        additions = added.isEmpty ? nil : added.map { ItemInput($0) }
    }
}

struct OrderDetails: Codable {
    let tableNumber: String?
    let visitType: String?
    let guestCounts: [GuestCount]
    let note: String?

    init(_ details: GuestDetails, original: String) {
        tableNumber = details.table.nonBlank
        visitType = details.visitType
        guestCounts = details.guestCounts
        note = original == details.note ? nil : details.note.trimmed
    }
}
