import Foundation

// Counter endpoints use 1,000,000 units per yen. The order list and discountYen use whole yen.
struct Counter: Decodable, Equatable {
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
    struct Registered: Decodable, Equatable {
        struct Rule: Decodable, Equatable { let name: String }
        let rule: Rule
    }
    var registeredDiscount: Registered?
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

extension CafeClient {
    // 全品の取消は数量の訂正ではない。確認中の会計・追加注文があれば中止する。
    func cancelUnpaidOrder(_ id: String, original: Counter) async throws {
        let path = "/v1/orders/\(id)"
        let current: Counter = try await get(path + "/counter")
        guard current == original, !current.paid,
              ["placed", "confirmed", "preparing", "ready"].contains(current.status)
        else { throw CafeError.input("注文が変更されました。最新の内容を確認してください。") }

        do {
            let result: Order = try await send("POST", path + "/cancel", Empty())
            guard result.id == id, result.cancelled else { throw CafeError.invalidResponse }
        } catch {
            // 取消後の応答だけが失われた場合は、再送せず会計詳細で確かめる。
            guard CafeError.uncertain(error),
                  let state: Counter = try? await get(path + "/counter"),
                  state.status == "cancelled" else { throw error }
        }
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
        guard counter.registeredDiscount == nil else { throw CafeError.input("登録割引との併用はできません。") }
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
    struct Review: Encodable {
        let preview: Bool
        let totalYen: Int
        let discountYen: Int

        init(confirmed: Counter? = nil) throws {
            preview = confirmed == nil
            let total = confirmed?.total ?? 0
            let discount = confirmed?.discount ?? 0
            guard total >= 0, discount >= 0, total % 1_000_000 == 0, discount % 1_000_000 == 0,
                  confirmed == nil || confirmed?.discount != nil else {
                throw CafeError.input("割引後の金額を確認できません。")
            }
            totalYen = total / 1_000_000
            discountYen = discount / 1_000_000
        }
    }
    var discountReview: Review?


    init(counter: Counter, edited: [Counter.Line], added: [CartLine]) throws {
        guard !counter.paid, counter.items.map(\.id) == edited.map(\.id),
              edited.allSatisfy({ (0...99).contains($0.quantity) })
        else { throw CafeError.input("明細を読み直してください。") }
        guard !added.isEmpty || edited.contains(where: { $0.quantity > 0 })
        else { throw CafeError.input("全品を削除する場合は注文を取り消してください。") }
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
