import Foundation

struct DiscountRule: Codable, Identifiable, Equatable {
    enum Kind: String, Codable { case fixed, percent }
    enum Scope: String, Codable, CaseIterable {
        case all, product, category, variant
        var label: String {
            switch self {
            case .all: return "全品"
            case .product: return "商品"
            case .category: return "カテゴリ"
            case .variant: return "種類"
            }
        }
    }
    var id = ""
    var revision = 0
    var name = ""
    var active = true
    var scope = Scope.all
    var targets: [String] = []
    var excludedProducts: [String] = []
    var minimumYen = 0
    var kind = Kind.fixed
    var value = 0

    var benefit: String { kind == .fixed ? yen(value) + "引き" : "\(value)%引き" }
    var valid: Bool {
        !name.trimmed.isEmpty && name.trimmed.unicodeScalars.count <= 60 &&
        (1...(kind == .percent ? 100 : 1_000_000_000)).contains(value) &&
        (0...1_000_000_000).contains(minimumYen) && targets.count <= 500 && excludedProducts.count <= 500 &&
        (scope == .all) == targets.isEmpty &&
        (scope != .product || Set(targets).isDisjoint(with: excludedProducts))
    }
}

struct DiscountSelection: Codable, Equatable {
    let store: String
    let id: String
    let revision: Int
    var requestKey = "ios-discount-" + UUID().uuidString.lowercased()
}

struct DiscountClaim: Encodable {
    let id: String
    let revision: Int
    let requestKey: String
    let subtotalYen: Int
    let discountYen: Int
}

struct DiscountCatalog: Decodable {
    struct Choice: Decodable, Identifiable {
        let id: String
        let name: String
        var storefrontId: String?
        var categoryId: String?
    }
    struct Quote {
        let rule: DiscountRule
        let eligible: Int
        let amount: Int
        var status: String {
            if eligible <= 0 { return "対象商品がありません" }
            if eligible < rule.minimumYen { return "あと\(yen(rule.minimumYen - eligible))で利用可" }
            if amount == 0 { return "割引額が0円です" }
            return "対象 \(yen(eligible))　\(yen(-amount))"
        }
    }
    let storeId: String
    let rules: [DiscountRule]
    let products: [Choice]
    let categories: [Choice]
    let variants: [Choice]

    func visibleRules(matching search: String) -> [DiscountRule] {
        rules.filter { $0.active && (search.isEmpty || MenuSearch($0.name + "割引" + conditions($0)).matches(search)) }
    }

    func choices(_ scope: DiscountRule.Scope) -> [Choice] {
        switch scope {
        case .all: return []
        case .product: return products
        case .category: return categories
        case .variant: return variants
        }
    }

    func conditions(_ rule: DiscountRule) -> String {
        func names(_ ids: [String], from choices: [Choice]) -> String {
            let first = ids.prefix(3).map { id in choices.first { $0.id == id }?.name ?? "登録解除済み" }
            return first.joined(separator: "、") + (ids.count > 3 ? " ほか\(ids.count - 3)件" : "")
        }
        var parts = [rule.scope == .all ? "全品" : names(rule.targets, from: choices(rule.scope))]
        if !rule.excludedProducts.isEmpty { parts.append(names(rule.excludedProducts, from: products) + "を除く") }
        if rule.minimumYen > 0 { parts.append("対象計\(yen(rule.minimumYen))以上") }
        return parts.joined(separator: "・")
    }

    func matches(_ line: CartLine, rule: DiscountRule) -> Bool {
        guard let product = products.first(where: { $0.id == line.productId || $0.storefrontId == line.productId })
        else { return rule.scope == .all && rule.excludedProducts.isEmpty }
        return matches(product, variant: line.variantId, rule: rule)
    }

    func eligibleProducts(for rule: DiscountRule) -> [Choice] {
        products.filter { matches($0, variant: nil, rule: rule) }
    }

    private func matches(_ product: Choice, variant: String?, rule: DiscountRule) -> Bool {
        guard !rule.excludedProducts.contains(product.id) else { return false }
        switch rule.scope {
        case .all: return true
        case .product: return rule.targets.contains(product.id)
        case .category: return product.categoryId.map(rule.targets.contains) ?? false
        case .variant: return variant.map(rule.targets.contains) ?? false
        }
    }

    func quote(_ rule: DiscountRule, lines: [CartLine]) -> Quote {
        let base = lines.filter { matches($0, rule: rule) }.reduce(0) { $0 + $1.total }
        var amount = 0
        if rule.active && rule.valid && base >= rule.minimumYen {
            amount = rule.kind == .fixed ? min(base, rule.value)
                : base / 100 * rule.value + base % 100 * rule.value / 100
        }
        return Quote(rule: rule, eligible: base, amount: amount)
    }

    func applied(to draft: OrderDraft) -> Quote? {
        guard let selected = draft.discount, storeId == selected.store,
              let rule = rules.first(where: { $0.id == selected.id && $0.revision == selected.revision })
        else { return nil }
        let result = quote(rule, lines: draft.lines)
        return result.amount > 0 ? result : nil
    }
}

extension OrderPad {
    var applied: DiscountCatalog.Quote? { discounts?.applied(to: draft) }
    var payable: Int { draft.total - (applied?.amount ?? 0) }

    func validateDiscount() {
        guard !draft.awaitingConfirmation, draft.discount != nil, discounts != nil, applied == nil else { return }
        draft.discount = nil
        discountNotice = "割引の内容または対象が変わったため、割引を外しました。"
    }

    func loadDiscounts(store: String?, saving rule: DiscountRule? = nil) async throws {
        let request = UUID()
        discountRequest = request
        let shop = store ?? ""
        if discounts?.storeId != shop { discounts = nil }
        discountError = nil
        let path = "/v1/menu/discounts"
        let query = [URLQueryItem(name: "store_id", value: shop)]
        do {
            let result: DiscountCatalog
            if let rule { result = try await client.send("PUT", path, rule, query: query) }
            else { result = try await client.get(path, query: query) }
            guard request == discountRequest, result.storeId == shop else {
                throw CafeError.input("店舗の割引を読み直してください。")
            }
            discounts = result
            validateDiscount()
        } catch {
            if request == discountRequest && !Task.isCancelled {
                if rule == nil { discounts = nil }
                discountError = message(for: error)
            }
            throw error
        }
    }
}
