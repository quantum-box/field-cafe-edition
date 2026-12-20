import Foundation

struct CartLine: Codable, Identifiable, Equatable {
    struct Key: Hashable { let product: String; let variant: String?; let options: [String] }

    let productId: String
    let name: String
    var unitPrice: Int
    var quantity = 1
    var variantId: String?
    var optionIds: [String] = []
    var choiceNames: [String] = []

    var id: Key { Key(product: productId, variant: variantId, options: optionIds) }
    var total: Int { unitPrice * quantity }
}

struct GuestCount: Codable, Equatable {
    let gender: String
    let ageBand: String
    var count: Int
}

struct GuestDetails: Codable, Equatable {
    var table = ""
    var note = ""
    var visitType: String?
    var guestCounts: [GuestCount] = []

    var count: Int { guestCounts.reduce(0) { $0 + $1.count } }
    var valid: Bool { table.trimmed.unicodeScalars.count <= 32 && note.trimmed.unicodeScalars.count <= 200 && count <= 99 }

    mutating func change(gender: String, age: String, by amount: Int) {
        guard (0...99).contains(count + amount) else { return }
        if let index = guestCounts.firstIndex(where: { $0.gender == gender && $0.ageBand == age }) {
            guestCounts[index].count += amount
            if guestCounts[index].count <= 0 { guestCounts.remove(at: index) }
        } else if amount > 0 {
            guestCounts.append(GuestCount(gender: gender, ageBand: age, count: amount))
        }
    }
}

struct OrderDraft: Codable, Equatable {
    var date = Japan.day()
    var lines: [CartLine] = []
    var details = GuestDetails()
    var awaitingConfirmation = false
    var discount: DiscountSelection?

    var quantity: Int { lines.reduce(0) { $0 + $1.quantity } }
    var total: Int { lines.reduce(0) { $0 + $1.total } }

    mutating func add(_ line: CartLine) {
        if lines.isEmpty { date = Japan.day() }
        if let index = lines.firstIndex(where: { $0.id == line.id }) {
            let count = lines[index].quantity + line.quantity
            lines[index] = line
            lines[index].quantity = min(count, 99)
        } else { lines.append(line) }
    }

    mutating func change(_ id: CartLine.Key, by delta: Int) {
        guard let index = lines.firstIndex(where: { $0.id == id }) else { return }
        lines[index].quantity = min(lines[index].quantity + delta, 99)
        if lines[index].quantity <= 0 { lines.remove(at: index) }
    }
}

struct ItemInput: Encodable {
    let productId: String
    let quantity: Int
    let variantId: String?
    let optionIds: [String]?
    let note: String?

    init(_ line: CartLine, note: String? = nil) {
        productId = line.productId
        quantity = line.quantity
        variantId = line.variantId
        optionIds = line.optionIds.isEmpty ? nil : line.optionIds
        self.note = note?.nonBlank
    }
}

struct PlaceOrder: Encodable {
    let sessionId = "mobile-staff-" + UUID().uuidString.lowercased()
    let channel = "staff"
    let fulfillmentMethod: String
    let tableNumber: String?
    let storeId: String?
    let items: [ItemInput]
    let guestCounts: [GuestCount]?
    let visitType: String?

    let counterDiscount: DiscountClaim?

    init(_ draft: OrderDraft, store: String?, discount: DiscountCatalog.Quote? = nil) {
        if let selected = draft.discount, let discount {
            counterDiscount = DiscountClaim(id: selected.id, revision: selected.revision, requestKey: selected.requestKey,
                                            subtotalYen: draft.total, discountYen: discount.amount)
        } else { counterDiscount = nil }
        tableNumber = draft.details.table.nonBlank
        fulfillmentMethod = tableNumber == nil ? "pickup" : "dine_in"
        storeId = store?.nonBlank
        items = draft.lines.map { ItemInput($0, note: draft.details.note) }
        guestCounts = draft.details.guestCounts.isEmpty ? nil : draft.details.guestCounts
        visitType = draft.details.visitType
    }
}
