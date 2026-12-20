import Foundation

/// One writer per order. Every screen displays the confirmed order plus the unsaved changes.
/// The running request stays in the projection until its response has been applied.
@MainActor
final class BoardUpdates {
    enum Change {
        case check(ServingMark)
        case move(from: String, to: BoardStage, back: Bool)
        case details(OrderDetails)

        func apply(to order: inout Order) {
            switch self {
            case .check(let mark):
                order.preview(mark)
            case let .move(_, stage, _):
                order.status = stage.status
                order.boardStageId = stage.id
            case .details(let details):
                order.tableNumber = details.tableNumber
                order.guestCount = details.guestCounts.reduce(0) { $0 + $1.count }
                if let note = details.note {
                    for index in order.items.indices { order.items[index].note = note.nonBlank }
                }
            }
        }
    }

    private(set) var confirmed: Order
    private var active: Change?
    private var waiting: [Change] = []
    private var localChecks: [String: [String?: Bool]] = [:]
    private var finishWhenServed = false
    private var automaticSteps = 0
    var task: Task<Bool, Never>?

    init(_ order: Order) { confirmed = order }

    var savingDetails: Bool {
        if case .details = active { return true }
        return waiting.contains { if case .details = $0 { return true }; return false }
    }

    func preview(_ settings: BoardSettings) -> Order {
        var order = confirmed
        active?.apply(to: &order)
        for change in waiting { change.apply(to: &order) }
        if finishWhenServed, order.open, order.allServed, settings.index(for: order) != nil,
           let end = settings.stages.last, end.status == "picked_up" {
            order.status = end.status
            order.boardStageId = end.id
        }
        return order
    }

    func matchesLastLocalCheck(_ mark: ServingMark) -> Bool {
        localChecks[mark.itemId]?[mark.partId] == mark.served
    }

    func check(_ mark: ServingMark) {
        localChecks[mark.itemId, default: [:]][mark.partId] = mark.served
        // A newer value supersedes a tap on the same part only. Bread and the
        // starter share an item ID, and must never cancel each other's writes.
        if let last = waiting.lastIndex(where: { change in
            if case .check(let old) = change { return old.itemId == mark.itemId && old.partId == mark.partId }
            return false
        }), waiting[last...].allSatisfy({ if case .check = $0 { return true }; return false }) {
            waiting.remove(at: last)
        }
        waiting.append(.check(mark))
        finishWhenServed = mark.served
        automaticSteps = 0
    }

    func move(from: String, to: BoardStage, back: Bool) {
        finishWhenServed = false
        waiting.append(.move(from: from, to: to, back: back))
    }

    func edit(_ details: OrderDetails) {
        waiting.append(.details(details))
    }

    /// Only advance after the server confirms all lines, using its actual stage each time.
    /// An uncheck received during a slow transition stops the remaining automatic moves.
    func next(_ settings: BoardSettings) -> Change? {
        if !waiting.isEmpty {
            active = waiting.removeFirst()
        } else if finishWhenServed, confirmed.open, confirmed.allServed,
                  automaticSteps < settings.stages.count,
                  let index = settings.index(for: confirmed),
                  let stage = settings.step(for: confirmed, back: false) {
            automaticSteps += 1
            active = .move(from: settings.stages[index].id, to: stage, back: false)
        }
        return active
    }

    func acknowledge(_ order: Order) {
        confirmed = order
        active = nil
    }

    func discardHandedOverCorrections() -> Bool {
        guard confirmed.status == "picked_up" else { return false }
        let count = waiting.count
        var returning = false
        waiting.removeAll { change in
            if case .move(_, _, true) = change { returning = true }
            guard !returning, case .check(let mark) = change, !mark.served else { return false }
            return confirmed.items.contains { $0.itemId == mark.itemId && confirmed.isServed($0) }
        }
        return waiting.count < count
    }

    func reject() {
        defer { active = nil }
        if case .details = active { return }
        // Only a failed transition invalidates moves based on its predicted stage.
        // Recalculate auto-handover from the taps still waiting, never from a failed tap.
        if case .move = active {
            waiting.removeAll { if case .move = $0 { return true }; return false }
        }
        finishWhenServed = false
        for change in waiting {
            switch change {
            case .check(let mark): finishWhenServed = mark.served
            case .move: finishWhenServed = false
            case .details: break
            }
        }
    }
}

extension BoardUpdates.Change {
    @MainActor
    func send(for order: Order, using client: CafeClient, settings: BoardSettings) async throws -> Order {
        let path = "/v1/orders/\(order.id)"
        let changed = CafeError.input("ほかの端末で注文が変わりました。最新の内容を確認してください。")
        guard !order.cancelled else { throw changed }
        var saved = order
        switch self {
        case .check(let mark):
            guard order.items.contains(where: { $0.itemId == mark.itemId }) else { throw changed }
            let result: ServingPosition = try await client.send("POST", path + "/board-served", mark)
            saved.servedItemIds = result.servedItemIds
            saved.servingParts = result.servingParts
            saved.servingUnavailable = nil
            // Partial checks do not put the entire line in servedItemIds.
            if let parts = saved.servingParts?[mark.itemId] {
                guard parts.first(where: { $0.id == mark.partId })?.served == mark.served else { throw changed }
            } else {
                guard mark.partId == nil || mark.partId == "main",
                      saved.servedItemIds.contains(mark.itemId) == mark.served else { throw changed }
            }
        case let .move(from, target, back):
            guard let index = settings.index(for: order), settings.stages[index].id == from,
                  settings.step(for: order, back: back)?.id == target.id,
                  target.status != "picked_up" || order.allServed else { throw changed }
            let action = back ? "board-back" : "board-advance"
            saved = try await client.send("POST", path + "/" + action, ["fromStageId": from])
            guard saved.id == order.id, let next = settings.index(for: saved),
                  back ? next < index : next > index else { throw changed }
            // Only older stage responses omit board positions. Keep new server
            // results, including checks and corrections from other terminals.
            if saved.status != "picked_up", saved.servingParts == nil, saved.servingUnavailable != true {
                saved.servedItemIds = order.servedItemIds
                saved.servingParts = order.servingParts
            }
            saved.guestCount = saved.guestCount ?? order.guestCount
        case .details(let body):
            let result: OrderDetails = try await client.send("PUT", path + "/details", body)
            apply(to: &saved) // The details API omits the memo in its response.
            Self.details(result).apply(to: &saved)
        }
        return saved
    }
}
