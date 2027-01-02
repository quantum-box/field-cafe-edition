import Foundation

struct MenuItem: Codable, Identifiable, Equatable {
    let id: String
    let name: String
    let description: String?
    let price: Int
    let category: String?
    let published: Bool
    let orderable: Bool
    let storefrontProductId: String?
    let imageUrls: [String]?
    let saleStartsAt: String?
    let saleEndsAt: String?

    var section: String { category?.nonBlank ?? "その他" }
}

struct Category: Codable, Identifiable, Equatable {
    let id: String
    let name: String
    let slug: String?
}

struct Categories: Codable { let categories: [Category] }
struct MenuItems: Codable { let items: [MenuItem] }

struct StaffMenu: Codable {
    struct Item: Codable {
        let id: String
        let name: String
        let price: Int
        let orderable: Bool
        let categoryId: String?
        let storefrontProductId: String?
        let imageUrls: [String]?
    }

    let categories: [Category]
    let items: [Item]

    func products(fallback: [MenuItem]) -> [Product] {
        var names: [String: String] = [:]
        for item in fallback {
            names[item.id] = item.category?.nonBlank
            if let id = item.storefrontProductId { names[id] = item.category?.nonBlank }
        }
        let labels = Dictionary(categories.map { ($0.id, $0.name) }, uniquingKeysWith: { a, _ in a })
        return items.map { item in
            let category = item.categoryId.flatMap { labels[$0]?.nonBlank } ?? names[item.id] ?? "その他"
            return Product(id: item.id, name: item.name, price: item.price, orderable: item.orderable,
                           category: category, soldAs: item.storefrontProductId,
                           photo: item.imageUrls?.first.flatMap(URL.init(string:)), search: MenuSearch(item.name + " " + category))
        }
    }
}

struct Product: Identifiable, Equatable {
    let id: String
    let name: String
    let price: Int
    var orderable: Bool
    let category: String
    let soldAs: String?
    let photo: URL?
    let search: MenuSearch
}

struct MenuSection<Item>: Identifiable {
    let id: String
    let items: [Item]
}

func groupedMenu<T>(_ items: [T], order: [String] = [], key: KeyPath<T, String>) -> [MenuSection<T>] {
    let groups = Dictionary(grouping: items, by: { $0[keyPath: key] })
    var seen = Set<String>()
    var names = (order + items.map { $0[keyPath: key] }).filter { name in
        name != "その他" && seen.insert(name).inserted
    }
    names.append("その他")
    return names.compactMap { name in groups[name].map { MenuSection(id: name, items: $0) } }
}

struct Selections: Codable, Equatable {
    struct Choice: Codable, Identifiable, Equatable {
        let id: String
        let name: String
        let priceDelta: Int
    }

    struct Group: Codable, Identifiable, Equatable {
        let id: String
        let name: String
        let selectionType: String
        let required: Bool
        let minSelect: Int
        let maxSelect: Int
        let options: [Choice]
        var minimum: Int { max(required ? 1 : 0, minSelect) }

        func toggling(_ choice: Choice, in current: Set<String>) -> Set<String> {
            if current.contains(choice.id) {
                if selectionType == "single" && minimum > 0 { return current }
                return current.subtracting([choice.id])
            }
            if selectionType == "single" { return [choice.id] }
            if maxSelect > 0 && current.count >= maxSelect { return current }
            return current.union([choice.id])
        }
    }

    let variants: [Choice]
    let optionGroups: [Group]
    static let plain = Selections(variants: [], optionGroups: [])
    var groups: [Group] {
        var result = optionGroups.sorted { $0.minimum > 0 && $1.minimum == 0 }
        if !variants.isEmpty {
            result.insert(Group(id: "", name: "サイズ・種類", selectionType: "single", required: true,
                                minSelect: 1, maxSelect: 1, options: variants), at: 0)
        }
        return result
    }

    func line(for product: Product, selected: [String: Set<String>]) -> CartLine? {
        guard product.orderable else { return nil }
        var line = CartLine(productId: product.id, name: product.name, unitPrice: product.price)
        for group in groups {
            let ids = selected[group.id] ?? []
            // Preserve the menu order so the same choices always merge into the same line.
            let choices = group.options.filter { ids.contains($0.id) }
            guard choices.count >= group.minimum, group.maxSelect == 0 || choices.count <= group.maxSelect else { return nil }
            for choice in choices {
                if group.id.isEmpty { line.variantId = choice.id }
                else { line.optionIds.append(choice.id) }
                line.choiceNames.append(choice.name)
                line.unitPrice += choice.priceDelta
            }
        }
        line.unitPrice = max(0, line.unitPrice)
        return line
    }
}

struct Recommendations: Decodable {
    struct Suggestion: Decodable { let id: String }
    let items: [Suggestion]
}

// Reordering the cart, changing quantities or selecting another size does not need another AI request.
struct RecommendationKey: Equatable {
    let day: String
    let products: Set<String>
    let guests: Int

    init(_ draft: OrderDraft) {
        day = draft.date
        products = Set(draft.lines.map(\.productId))
        guests = draft.details.count
    }
}

struct RecommendationRequest: Encodable, Equatable {
    struct Line: Encodable, Equatable { let name: String; let category: String?; var quantity: Int }
    struct Candidate: Encodable, Equatable { let id: String; let name: String; let category: String; let price: Int }
    let cart: [Line]
    let candidates: [Candidate]
    let guestCount: Int?

    init(products: [Product], draft: OrderDraft) {
        var lines: [Line] = []
        var indices: [String: Int] = [:]
        for item in draft.lines {
            if let index = indices[item.productId] { lines[index].quantity += item.quantity }
            else {
                indices[item.productId] = lines.count
                let category = products.first { $0.id == item.productId }?.category
                lines.append(Line(name: item.name, category: category, quantity: item.quantity))
            }
        }
        cart = lines
        guestCount = draft.details.count > 0 ? draft.details.count : nil
        candidates = Self.availableProducts(products)
    }

    static func availableProducts(_ products: [Product]) -> [Candidate] {
        products.filter(\.orderable).map { Candidate(id: $0.id, name: $0.name, category: $0.category, price: $0.price) }
    }
}
