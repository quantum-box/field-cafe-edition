import Foundation
import Combine

@MainActor
final class Catalog: ObservableObject {
    let client: CafeClient
    @Published private(set) var products: [Product] = []
    @Published private(set) var productCategories: [String: String] = [:]
    @Published private(set) var items: [MenuItem]
    @Published private(set) var categories: [Category]
    @Published private(set) var loading = false
    @Published private(set) var menuError: String?
    @Published private(set) var adminError: String?
    private var revision = UUID()

    init(_ client: CafeClient) {
        self.client = client
        let cache = client.session.cache
        items = cache.read("items", for: client.tenant) ?? []
        categories = cache.read("categories", for: client.tenant) ?? []
        if let menu: StaffMenu = cache.read("menu", for: client.tenant) { apply(menu) }
    }

    private func apply(_ menu: StaffMenu) {
        products = menu.products(fallback: items)
        var result: [String: String] = [:]
        for product in products {
            result[product.id] = product.category
            if let id = product.soldAs { result[id] = product.category }
        }
        productCategories = result
    }

    func reload() async {
        let request = UUID()
        revision = request
        loading = true
        defer { if revision == request { loading = false } }
        async let admin: Void = loadItems(request)
        async let order: Void = loadCategories(request)
        var response: StaffMenu?
        do {
            let menu: StaffMenu = try await client.get("/v1/menu", query: [.init(name: "scope", value: "staff")])
            guard request == revision else { return }
            response = menu
            menuError = nil
            apply(menu)
            client.session.cache.write(menu, key: "menu", for: client.tenant)
        } catch {
            if request == revision && !Task.isCancelled { menuError = message(for: error) }
        }
        _ = await (admin, order)
        if request == revision, let response { apply(response) }
    }

    private func loadItems(_ request: UUID) async {
        do {
            let result: MenuItems = try await client.get("/v1/menu/items")
            guard request == revision else { return }
            items = result.items
            adminError = nil
            client.session.cache.write(items, key: "items", for: client.tenant)
        } catch {
            if request == revision && !Task.isCancelled { adminError = message(for: error) }
        }
    }

    private func loadCategories(_ request: UUID) async {
        if let result: Categories = try? await client.get("/v1/menu/categories"), request == revision {
            updateCategories(result.categories)
        }
    }

    func updateCategories(_ list: [Category]) {
        categories = list
        client.session.cache.write(list, key: "categories", for: client.tenant)
    }

    func replace(_ item: MenuItem) {
        if let index = items.firstIndex(where: { $0.id == item.id }) { items[index] = item }
        else { items.append(item) }
        client.session.cache.write(items, key: "items", for: client.tenant)
    }

    func remove(_ item: MenuItem) async throws {
        try await client.delete("/v1/menu/items/\(item.id)")
        items.removeAll { $0.id == item.id }
        client.session.cache.write(items, key: "items", for: client.tenant)
        await reload()
    }
}

@MainActor
final class OrderPad: ObservableObject {
    let client: CafeClient
    @Published var draft: OrderDraft {
        didSet {
            if client.isCurrent { client.session.cache.write(draft, key: "draft", for: client.tenant) }
        }
    }
    @Published private(set) var sending = false
    @Published var discounts: DiscountCatalog?
    @Published var discountError: String?
    @Published var discountNotice: String?
    var discountRequest = UUID()
    @Published var receipt: String?
    @Published var error: String?

    init(_ client: CafeClient) {
        self.client = client
        let saved: OrderDraft? = client.session.cache.read("draft", for: client.tenant)
        if let saved, saved.date == Japan.day() { draft = saved }
        else { draft = OrderDraft() }
    }

    func submit(store: Store?) async -> Order? {
        guard !sending, !draft.awaitingConfirmation, !draft.lines.isEmpty, draft.details.valid else { return nil }
        sending = true
        error = nil
        defer { sending = false }
        if let selected = draft.discount, selected.store != (store?.id ?? "") || applied == nil {
            error = "割引を読み直すか、外してください。"
            return nil
        }
        let body = PlaceOrder(draft, store: store?.id, discount: applied)
        // Persist uncertainty before sending. An interrupted checkout must never auto-replay.
        draft.awaitingConfirmation = true
        do {
            let order: Order = try await client.send("POST", "/v1/orders", body)
            receipt = "注文 \(order.reference) を受け付けました。"
            draft = OrderDraft()
            discountNotice = nil
            return order
        } catch {
            draft.awaitingConfirmation = CafeError.uncertain(error)
            self.error = draft.awaitingConfirmation ? nil : message(for: error)
            return nil
        }
    }
}
