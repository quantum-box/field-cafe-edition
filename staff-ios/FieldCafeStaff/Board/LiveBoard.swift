import Combine
import Foundation

@MainActor
final class LiveBoard: ObservableObject {
    let client: CafeClient
    @Published private(set) var stores: [Store]
    @Published private(set) var selection: String?
    @Published private(set) var settings: BoardSettings
    @Published private(set) var today: [Order]
    @Published private(set) var history: [Order]
    @Published private(set) var totals: DaySummary?
    @Published private(set) var updated: Date?
    @Published private(set) var loaded = false
    @Published private(set) var loadingHistory = false
    @Published private(set) var boardError: String?
    @Published private(set) var historyError: String?
    @Published private(set) var pending: Set<String> = []
    @Published var actionError: String?
    @Published var selectedID: String?

    var store: Store? { Store.current(in: stores, selection: selection) }
    var visible: [Order] { today.filter { !$0.cancelled && $0.visible(in: store) } }
    var visibleHistory: [Order] { history.filter { $0.visible(in: store) } }

    private let chime = OrderChime()
    private var notifications = OrderNotifications()
    private var revision = UUID()
    private var totalsRequest = UUID()
    private var boardRequest = UUID()
    private var historyRequest = UUID()

    init(_ client: CafeClient) {
        self.client = client
        let cache = client.session.cache
        let tenant = client.tenant
        stores = cache.read("stores", for: tenant) ?? []
        selection = cache.read("store", for: tenant)
        settings = cache.read("settings", for: tenant) ?? .defaults
        let first: [Order] = cache.read("today", for: tenant) ?? []
        let day = Japan.day()
        today = first.filter { $0.open || $0.date.map { Japan.day($0) } == day }
        history = cache.read("history", for: tenant) ?? []
    }

    func select(_ store: Store?) {
        selection = store?.id
        client.session.cache.write(selection ?? "", key: "store", for: client.tenant)
        selectedID = nil
        notifications = OrderNotifications()
        totals = nil
    }

    func loadStores() async {
        if let list: [Store] = try? await client.get("/v1/order-stores") {
            let previous = store
            stores = list
            client.session.cache.write(list, key: "stores", for: client.tenant)
            if previous != store {
                totals = nil
                notifications = OrderNotifications()
                selectedID = nil
                if loaded { await loadTotals() }
            }
        }
    }

    func watch() async {
        notifications = OrderNotifications()
        async let settings: Void = loadSettings()
        async let first: Void = reload(forceTotals: true)
        _ = await (settings, first)
        var ticks = 0
        while !Task.isCancelled && client.isCurrent {
            do { try await Task.sleep(nanoseconds: 5_000_000_000) } catch { return }
            ticks += 1
            await reload(forceTotals: ticks.isMultiple(of: 12))
        }
    }

    func loadSettings() async {
        if let result: BoardSettings = try? await client.get("/v1/order-board"), (try? result.validated()) != nil {
            applySettings(result)
        }
    }

    func applySettings(_ result: BoardSettings) {
        settings = result
        client.session.cache.write(result, key: "settings", for: client.tenant)
    }

    func reload(forceTotals: Bool = false) async {
        let request = UUID()
        boardRequest = request
        let atStart = revision
        do {
            let result: Orders = try await client.get("/v1/orders", query: [.init(name: "scope", value: "today")])
            guard boardRequest == request, atStart == revision, !Task.isCancelled else { return }
            loaded = true
            boardError = nil
            let changed = today != result.orders
            if changed {
                today = result.orders
                client.session.cache.write(today, key: "today", for: client.tenant)
            }
            if notifications.update(visible) { chime.play() }
            updated = Date()
            if changed || forceTotals || (totals == nil && (store != nil || stores.count < 2)) { await loadTotals() }
        } catch {
            if boardRequest == request && !Task.isCancelled {
                loaded = true
                boardError = message(for: error)
            }
        }
    }

    private func loadTotals() async {
        let request = UUID()
        totalsRequest = request
        let id = store?.id
        guard id != nil || stores.count < 2 else { totals = nil; return }
        let result: DaySummary? = try? await client.get("/v1/counter/day", query: [
            .init(name: "date", value: Japan.day()), .init(name: "store_id", value: id ?? "")
        ])
        if request == totalsRequest, id == store?.id { totals = result }
    }

    func loadHistory() async {
        let request = UUID()
        historyRequest = request
        let atStart = revision
        loadingHistory = true
        defer { if request == historyRequest { loadingHistory = false } }
        do {
            let results: Orders = try await client.get("/v1/orders", query: [.init(name: "scope", value: "all")])
            guard request == historyRequest, atStart == revision else { return }
            history = results.orders
            historyError = nil
            client.session.cache.write(history, key: "history", for: client.tenant)
        } catch {
            if request == historyRequest && !Task.isCancelled { historyError = message(for: error) }
        }
    }

    func find(_ id: String) -> Order? {
        visible.first { $0.id == id } ?? visibleHistory.first { $0.id == id }
    }

    private func replace(_ order: Order) {
        revision = UUID()
        if let index = today.firstIndex(where: { $0.id == order.id }) { today[index] = order }
        if let index = history.firstIndex(where: { $0.id == order.id }) { history[index] = order }
    }

    func refreshAfterEdit(_ id: String) async {
        revision = UUID()
        if let updated: Order = try? await client.get("/v1/orders/\(id)") { replace(updated) }
        await reload(forceTotals: true)
        if history.contains(where: { $0.id == id }) { await loadHistory() }
    }

    func accept(_ order: Order) {
        revision = UUID()
        // A poll may receive this order before the POST returns.
        if !today.contains(where: { $0.id == order.id }) { today.insert(order, at: 0) }
        if !history.contains(where: { $0.id == order.id }) { history.insert(order, at: 0) }
    }

    func perform(_ order: Order, operation: @escaping () async throws -> Void) {
        guard pending.insert(order.id).inserted else { return }
        actionError = nil
        Task {
            defer { pending.remove(order.id) }
            do { try await operation() }
            catch is CancellationError { return }
            catch {
                actionError = message(for: error)
                await loadSettings()
            }
            await refreshAfterEdit(order.id)
        }
    }

    private func move(_ order: Order, back: Bool) async throws -> Order {
        guard let index = settings.index(for: order), let target = settings.step(for: order, back: back),
              target.status != "picked_up" || order.allServed else { return order }
        let action = back ? "board-back" : "board-advance"
        var next: Order = try await client.send("POST", "/v1/orders/\(order.id)/\(action)",
                                                 ["fromStageId": settings.stages[index].id])
        if next.status != "picked_up" { next.servedItemIds = order.servedItemIds }
        next.guestCount = next.guestCount ?? order.guestCount
        replace(next)
        return next
    }

    func advance(_ order: Order, back: Bool = false) {
        perform(order) { _ = try await self.move(order, back: back) }
    }

    func toggle(_ item: Order.Item, on order: Order) {
        struct Mark: Encodable { let itemId: String; let served: Bool }
        struct Position: Decodable { let servedItemIds: [String] }
        guard !item.itemId.isEmpty, !order.cancelled else { return }
        let mark = Mark(itemId: item.itemId, served: !order.servedItemIds.contains(item.itemId))
        perform(order) {
            let result: Position = try await self.client.send("POST", "/v1/orders/\(order.id)/board-served", mark)
            var current = order
            current.servedItemIds = result.servedItemIds
            self.replace(current)
            guard mark.served && current.allServed else { return }
            // A transition can skip a status or stay within it. Always use the stage the server returned.
            for _ in self.settings.stages.indices {
                guard current.open, current.allServed, let before = self.settings.index(for: current) else { break }
                current = try await self.move(current, back: false)
                if self.settings.index(for: current) == before { break }
            }
        }
    }

    func pay(_ order: Order, method: String?) {
        perform(order) {
            let path = "/v1/orders/\(order.id)"
            let counter: Counter = try await self.client.get(path + "/counter")
            let body = try counter.payment(for: order, method: method)
            let action = method == nil ? "/counter-payment-void" : "/counter-payment"
            let _: Empty = try await self.client.send("POST", path + action, body)
        }
    }
}
