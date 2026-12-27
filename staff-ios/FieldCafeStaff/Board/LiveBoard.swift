import Combine
import Foundation

@MainActor
final class LiveBoard: ObservableObject {
    let client: CafeClient
    @Published private(set) var stores: [Store]
    @Published private(set) var selection: String?
    @Published private(set) var settings: BoardSettings
    @Published private var savedToday: [Order]
    @Published private var savedHistory: [Order]
    @Published private(set) var totals: DaySummary?
    @Published private(set) var updated: Date?
    @Published private(set) var live = false
    @Published private(set) var loaded = false
    @Published private(set) var loadingHistory = false
    @Published private(set) var boardError: String?
    @Published private(set) var historyError: String?
    @Published private var previews: [String: Order] = [:]
    @Published private(set) var paying: Set<String> = []
    @Published var actionError: String?
    @Published var selectedID: String?

    var store: Store? { Store.current(in: stores, selection: selection) }
    var today: [Order] { displaying(savedToday) }
    var history: [Order] { displaying(savedHistory) }
    var visible: [Order] { today.filter { !$0.cancelled && $0.visible(in: store) } }
    var visibleHistory: [Order] { history.filter { $0.visible(in: store) } }
    var syncingCount: Int { previews.values.filter { $0.visible(in: store) }.count }
    func syncing(_ id: String) -> Bool { previews[id] != nil }
    func completing(_ id: String) -> Bool {
        previews[id]?.status == "picked_up" && updates[id]?.confirmed.status != "picked_up"
    }
    func savingDetails(_ id: String) -> Bool { updates[id]?.savingDetails == true }

    private func displaying(_ orders: [Order]) -> [Order] {
        previews.isEmpty ? orders : orders.map { previews[$0.id] ?? $0 }
    }

    private let chime = OrderChime()
    private var notifications = OrderNotifications()
    private var updates: [String: BoardUpdates] = [:]
    private var editsDuringBoardRead: Set<String>?
    private var editsDuringHistoryRead: Set<String>?
    private var detailRequests: [String: UUID] = [:]
    private var unsavedDetails: [String: OrderDetails] = [:]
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
        savedToday = first.filter { $0.open || $0.date.map { Japan.day($0) } == day }
            .map { $0.requiringBoardRead() }
        let recent: [Order] = cache.read("history", for: tenant) ?? []
        savedHistory = recent.map { $0.requiringBoardRead() }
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
        async let events: Void = listen()
        var ticks = 0
        while !Task.isCancelled && client.isCurrent {
            do { try await Task.sleep(nanoseconds: 5_000_000_000) } catch { return }
            ticks += 1
            await reload(forceTotals: ticks.isMultiple(of: 12))
            if ticks.isMultiple(of: 12) { await loadSettings() }
        }
        _ = await events
    }

    private func listen() async {
        var retry: UInt64 = 1
        while !Task.isCancelled && client.isCurrent {
            do {
                // Do not block the next socket receive on a list or totals request.
                var refresh: Task<Void, Never>?
                var pending = false
                var settings = false
                defer { refresh?.cancel() }
                try await client.subscribeToBoard { event, order in
                    if let order { receiveNew(order) }
                    if event == .ready {
                        live = true
                        retry = 1
                    }
                    pending = true
                    if event != .changed { settings = true }
                    guard refresh == nil else { return }
                    refresh = Task { @MainActor [self] in
                        defer { refresh = nil }
                        while pending && !Task.isCancelled && client.isCurrent {
                            let full = settings
                            pending = false
                            settings = false
                            if full { await loadSettings() }
                            await reload(forceTotals: full)
                        }
                    }
                }
            } catch { /* The five-second refresh keeps running while offline. */ }
            live = false
            do { try await Task.sleep(nanoseconds: retry * 1_000_000_000) } catch { return }
            retry = min(retry * 2, 30)
        }
    }

    func receiveNew(_ order: Order) {
        guard saved(order.id) == nil, !syncing(order.id) else { return }
        accept(order, awaitingPositions: true)
        if notifications.update(visible) { chime.play() }
        updated = Date()
    }

    func loadSettings() async {
        if let result: BoardSettings = try? await client.get("/v1/order-board"), (try? result.validated()) != nil {
            applySettings(result)
        }
    }

    func applySettings(_ result: BoardSettings) {
        guard result.revision >= settings.revision else { return }
        settings = result
        client.session.cache.write(result, key: "settings", for: client.tenant)
    }

    /// Read the latest settings first so another device's menus and stages are not overwritten.
    func saveServing(_ checklist: ServingChecklist, for id: String) async throws {
        var latest: BoardSettings = try await client.get("/v1/order-board")
        try latest.setServing(checklist, for: id)
        applySettings(try await client.send("PUT", "/v1/order-board", latest.validated()))
    }

    func reload(forceTotals: Bool = false) async {
        let request = UUID()
        boardRequest = request
        editsDuringBoardRead = []
        defer { if boardRequest == request { editsDuringBoardRead = nil } }
        do {
            let result: Orders = try await client.get("/v1/orders", query: [.init(name: "scope", value: "today")])
            guard boardRequest == request, !Task.isCancelled else { return }
            loaded = true
            boardError = nil
            let fresh = merged(result.orders, into: savedToday, protecting: editsDuringBoardRead)
            let changed = savedToday != fresh
            if changed {
                savedToday = fresh
                client.session.cache.write(fresh, key: "today", for: client.tenant)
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
        editsDuringHistoryRead = []
        loadingHistory = true
        defer {
            if request == historyRequest {
                editsDuringHistoryRead = nil
                loadingHistory = false
            }
        }
        do {
            let results: Orders = try await client.get("/v1/orders", query: [.init(name: "scope", value: "all")])
            guard request == historyRequest, !Task.isCancelled else { return }
            savedHistory = merged(results.orders, into: savedHistory, protecting: editsDuringHistoryRead)
            historyError = nil
            client.session.cache.write(savedHistory, key: "history", for: client.tenant)
        } catch {
            if request == historyRequest && !Task.isCancelled { historyError = message(for: error) }
        }
    }

    func find(_ id: String) -> Order? {
        guard let order = previews[id] ?? saved(id), order.visible(in: store) else { return nil }
        return order
    }

    /// A poll started before a tap can finish after the write. Keep those orders, while
    /// still accepting new tickets and unrelated updates from other terminals.
    private func merged(_ remote: [Order], into existing: [Order], protecting edits: Set<String>?) -> [Order] {
        let held = Set(updates.keys).union(edits ?? [])
        guard !held.isEmpty else { return remote }
        var missing = held
        let refreshed = remote.map { incoming -> Order in
            guard held.contains(incoming.id) else { return incoming }
            missing.remove(incoming.id)
            return saved(incoming.id) ?? incoming
        }
        return existing.filter { missing.contains($0.id) } + refreshed
    }

    private func saved(_ id: String) -> Order? {
        savedToday.first { $0.id == id } ?? savedHistory.first { $0.id == id }
    }

    private func invalidateReads(_ id: String) {
        editsDuringBoardRead?.insert(id)
        editsDuringHistoryRead?.insert(id)
        detailRequests[id] = nil
    }

    private func replace(_ order: Order) {
        invalidateReads(order.id)
        if let index = savedToday.firstIndex(where: { $0.id == order.id }), savedToday[index] != order {
            savedToday[index] = order
            client.session.cache.write(savedToday, key: "today", for: client.tenant)
        }
        if let index = savedHistory.firstIndex(where: { $0.id == order.id }), savedHistory[index] != order {
            savedHistory[index] = order
            client.session.cache.write(savedHistory, key: "history", for: client.tenant)
        }
    }

    @discardableResult
    func refreshOrder(_ id: String) async -> Bool {
        guard !syncing(id) else { return false }
        let original = saved(id)
        let request = UUID()
        detailRequests[id] = request
        defer { if detailRequests[id] == request { detailRequests[id] = nil } }
        if let order: Order = try? await client.get("/v1/orders/\(id)"),
           order.id == id, detailRequests[id] == request, !syncing(id), !Task.isCancelled,
           saved(id) == original {
            replace(order)
            return true
        }
        return false
    }

    func refreshAfterEdit(_ id: String) async {
        invalidateReads(id)
        let refreshed = await refreshOrder(id)
        await reload(forceTotals: true)
        if !refreshed, savedHistory.contains(where: { $0.id == id }) { await loadHistory() }
    }

    func accept(_ order: Order, awaitingPositions: Bool = false) {
        invalidateReads(order.id)
        let order = awaitingPositions ? order.requiringBoardRead() : order
        // A poll may receive this order before the POST returns.
        if !savedToday.contains(where: { $0.id == order.id }) { savedToday.insert(order, at: 0) }
        if !savedHistory.contains(where: { $0.id == order.id }) { savedHistory.insert(order, at: 0) }
    }

    func toggle(_ item: Order.Item, on order: Order, partID: String? = nil) {
        guard let current = find(order.id),
              let intent = order.nextMark(for: item, partID: partID, completing: syncing(order.id)),
              let mark = current.nextMark(for: item, partID: partID, completing: completing(order.id)),
              intent == mark || updates[order.id]?.matchesLastLocalCheck(intent) == true else { return }
        enqueue(current) { $0.check(mark) }
    }

    func advance(_ order: Order, back: Bool = false) {
        guard !completing(order.id), let current = find(order.id), let index = settings.index(for: current),
              index == settings.index(for: order), let target = settings.step(for: current, back: back),
              target.status != "picked_up" || current.allServed else { return }
        enqueue(current) { $0.move(from: settings.stages[index].id, to: target, back: back) }
    }

    func draftDetails(_ id: String) -> OrderDetails? { unsavedDetails[id] }

    @discardableResult
    func saveDetails(_ details: OrderDetails, for order: Order) -> Bool {
        guard let current = find(order.id) else { return false }
        return enqueue(current) { $0.edit(details) }
    }

    @discardableResult
    private func enqueue(_ order: Order, change: (BoardUpdates) -> Void) -> Bool {
        guard client.isCurrent, !order.cancelled, !paying.contains(order.id) else { return false }
        let queue = updates[order.id] ?? BoardUpdates(order)
        change(queue)
        updates[order.id] = queue
        previews[order.id] = queue.preview(settings)
        if queue.task == nil {
            detailRequests[order.id] = nil
            queue.task = Task { await self.flush(queue) }
        }
        return true
    }

    private func flush(_ queue: BoardUpdates) async -> Bool {
        let id = queue.confirmed.id
        var success = true
        var updateTotals = false
        var needsOrderRead = false
        defer {
            queue.task = nil
            updates[id] = nil
            previews[id] = nil
        }
        while client.isCurrent, let change = queue.next(settings) {
            var refreshStages = false
            do {
                let result = try await change.send(for: queue.confirmed, using: client, settings: settings)
                guard client.isCurrent else { return false }
                queue.acknowledge(result)
                switch change {
                case .check:
                    needsOrderRead = true
                case .details:
                    needsOrderRead = true
                    unsavedDetails[id] = nil
                    updateTotals = true
                case .move: break
                }
            } catch {
                guard client.isCurrent else { return false }
                success = false
                if case .details(let details) = change { unsavedDetails[id] = details }
                queue.reject()
                previews[id] = queue.preview(settings)
                actionError = "\(queue.confirmed.reference)　\(message(for: error))"
                // A lost response can mean the server already committed part of a handover.
                if let fresh: Order = try? await client.get("/v1/orders/\(id)"), fresh.id == id {
                    queue.acknowledge(fresh)
                    needsOrderRead = false
                }
                if case .move = change { refreshStages = true }
            }
            if queue.discardHandedOverCorrections() {
                success = false
                actionError = "\(queue.confirmed.reference)　お渡し済みの品のチェックは外せません。未会計の場合は先に注文を前の段階に戻してください。"
            }
            let preview = queue.preview(settings)
            if previews[id] != preview { previews[id] = preview }
            if refreshStages { await loadSettings() }
        }
        guard client.isCurrent else { return false }
        replace(queue.confirmed)
        // Check and details responses are partial. History on iPhone does not poll.
        // Fetch once per batch, off the write path. A newer tap invalidates this read.
        if needsOrderRead { Task { await refreshOrder(id) } }
        if updateTotals { Task { await loadTotals() } }
        return success
    }

    func pay(_ order: Order, method: String?) {
        guard client.isCurrent, paying.insert(order.id).inserted else { return }
        let previous = updates[order.id]?.task
        Task {
            defer { paying.remove(order.id) }
            let synchronized = await previous?.value
            guard client.isCurrent else { return }
            if synchronized == false {
                actionError = "\(order.reference)　注文の同期に失敗したため、会計の変更は送信していません。最新の内容を確認してください。"
                return
            }
            let path = "/v1/orders/\(order.id)"
            do {
                let counter: Counter = try await client.get(path + "/counter")
                let body = try counter.payment(for: order, method: method)
                let action = method == nil ? "/counter-payment-void" : "/counter-payment"
                let _: Empty = try await client.send("POST", path + action, body)
                guard client.isCurrent else { return }
                // Only show a completed payment after the version-checked write succeeded.
                if var current = saved(order.id) {
                    current.paymentStatus = method == nil ? "unpaid" : "paid"
                    current.counterPaymentMethod = method
                    replace(current)
                }
            } catch is CancellationError { return }
            catch {
                guard client.isCurrent else { return }
                actionError = message(for: error)
                await refreshOrder(order.id)
            }
            Task { await reload(forceTotals: true) }
        }
    }
}
