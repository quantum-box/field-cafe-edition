import Foundation
import Combine

@MainActor
final class Catalog: ObservableObject {
    let client: CafeClient
    @Published private var listed: [Product] = []
    @Published private var availability: [String: Bool] = [:]
    @Published private var pendingAvailability: [String: Bool] = [:]
    @Published private(set) var availabilityErrors: [String: String] = [:]
    private var availabilityRequests: [String: UUID] = [:]
    private var selections: [String: (value: Selections, expires: Date)] = [:]
    private var choicesRevision = UUID()
    private struct Availability: Codable { let soldOut: Bool }

    var products: [Product] {
        guard !pendingAvailability.isEmpty else { return listed }
        return listed.map { product in
            guard pendingAvailability[product.soldAs ?? product.id] == true else { return product }
            var unavailable = product
            unavailable.orderable = false
            return unavailable
        }
    }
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
        listed = menu.products(fallback: items)
        var result: [String: String] = [:]
        for product in listed {
            result[product.id] = product.category
            if let id = product.soldAs { result[id] = product.category }
        }
        productCategories = result
    }

    func reload() async {
        let request = UUID()
        revision = request
        invalidateChoices()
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
        invalidateChoices()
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

    private func invalidateChoices() {
        choicesRevision = UUID()
        selections.removeAll()
    }

    /// Reuse only recent choices for this menu. Never cache a pre-edit response.
    func cachedChoices(for id: String) -> Selections? {
        guard client.isCurrent, let cached = selections[id], cached.expires > Date() else { return nil }
        return cached.value
    }

    func choices(for id: String) async throws -> Selections {
        if let cached = cachedChoices(for: id) { return cached }
        let menu = choicesRevision
        let result: Selections = try await client.get("/v1/menu/selections/\(id)")
        guard menu == choicesRevision else {
            throw CafeError.input("メニューが更新されました。もう一度商品を選んでください。")
        }
        selections[id] = (result, Date().addingTimeInterval(60))
        return result
    }

    func soldOut(_ id: String) -> Bool? { pendingAvailability[id] ?? availability[id] }
    func updatingAvailability(_ id: String) -> Bool { pendingAvailability[id] != nil }

    func loadAvailability(_ id: String, after requested: Bool? = nil) async {
        guard !updatingAvailability(id) else { return }
        let request = UUID()
        availabilityRequests[id] = request
        defer { if availabilityRequests[id] == request { availabilityRequests[id] = nil } }
        let result: Availability? = try? await client.get("/v1/menu/products/\(id)/availability")
        guard availabilityRequests[id] == request, client.isCurrent, !Task.isCancelled else { return }
        availability[id] = result?.soldOut
        if let result, requested == nil || result.soldOut == requested { availabilityErrors[id] = nil }
    }

    func setSoldOut(_ value: Bool, for id: String) {
        guard client.isCurrent, let previous = soldOut(id), value != previous else { return }
        availabilityRequests[id] = nil
        availabilityErrors[id] = nil
        let running = updatingAvailability(id)
        pendingAvailability[id] = value
        if !running { Task { await saveAvailability(id) } }
    }

    private func saveAvailability(_ id: String) async {
        while let requested = pendingAvailability[id], client.isCurrent {
            do {
                let result: Availability = try await client.send(
                    "PUT", "/v1/menu/products/\(id)/availability", Availability(soldOut: requested))
                availability[id] = result.soldOut
                if result.soldOut {
                    for index in listed.indices where (listed[index].soldAs ?? listed[index].id) == id {
                        listed[index].orderable = false
                    }
                }
                if result.soldOut != pendingAvailability[id] {
                    if requested != pendingAvailability[id] { continue }
                    availabilityErrors[id] = "販売状況が変更されました。現在の状態を確認してください。"
                }
            } catch {
                guard client.isCurrent else { break }
                if requested != pendingAvailability[id] { continue }
                availabilityErrors[id] = message(for: error)
                if CafeError.uncertain(error) {
                    pendingAvailability[id] = nil
                    await loadAvailability(id, after: requested)
                    await reload()
                    return
                }
            }
            pendingAvailability[id] = nil
            await reload()
            return
        }
        pendingAvailability[id] = nil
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
        if let saved, saved.date == Japan.day() || saved.awaitingConfirmation { draft = saved }
        else { draft = OrderDraft() }
    }

    @discardableResult
    func startNewDayIfNeeded(today: String = Japan.day()) -> Bool {
        guard draft.date != today, !sending, !draft.awaitingConfirmation else { return false }
        draft = OrderDraft(date: today)
        discountNotice = nil
        receipt = nil
        error = nil
        return true
    }

    func submit(store: Store?, started: () -> Void = {}) async -> Order? {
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
        started()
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
