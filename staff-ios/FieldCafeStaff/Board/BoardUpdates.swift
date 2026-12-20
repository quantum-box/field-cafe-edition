import Foundation

/// One writer per order. Every screen displays the confirmed order plus the unsaved changes.
/// The running request stays in the projection until its response has been applied.
@MainActor
final class BoardUpdates {
    struct Mark: Encodable {
        let itemId: String
        let served: Bool
    }

    enum Change {
        case check(Mark)
        case move(from: String, to: BoardStage, back: Bool)
        case details(OrderDetails)

        func apply(to order: inout Order) {
            switch self {
            case .check(let mark):
                order.servedItemIds.removeAll { $0 == mark.itemId }
                if mark.served { order.servedItemIds.append(mark.itemId) }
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

    func toggle(_ itemID: String, settings: BoardSettings) {
        let served = !preview(settings).servedItemIds.contains(itemID)
        // Keep the latest absolute value for a line, without reordering it across a stage change.
        if let last = waiting.lastIndex(where: { change in
            if case .check(let mark) = change { return mark.itemId == itemID }
            return false
        }), waiting[last...].allSatisfy({ if case .check = $0 { return true }; return false }) {
            waiting.remove(at: last)
        }
        waiting.append(.check(Mark(itemId: itemID, served: served)))
        finishWhenServed = served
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
            struct Position: Decodable { let servedItemIds: [String] }
            guard order.items.contains(where: { $0.itemId == mark.itemId }) else { throw changed }
            let result: Position = try await client.send("POST", path + "/board-served", mark)
            saved.servedItemIds = result.servedItemIds
            guard saved.servedItemIds.contains(mark.itemId) == mark.served else { throw changed }
        case let .move(from, target, back):
            guard let index = settings.index(for: order), settings.stages[index].id == from,
                  settings.step(for: order, back: back)?.id == target.id,
                  target.status != "picked_up" || order.allServed else { throw changed }
            let action = back ? "board-back" : "board-advance"
            saved = try await client.send("POST", path + "/" + action, ["fromStageId": from])
            guard saved.id == order.id, let next = settings.index(for: saved),
                  back ? next < index : next > index else { throw changed }
            // Intermediate stage responses omit the board's served-item state.
            if saved.status != "picked_up" { saved.servedItemIds = order.servedItemIds }
            saved.guestCount = saved.guestCount ?? order.guestCount
        case .details(let body):
            let result: OrderDetails = try await client.send("PUT", path + "/details", body)
            apply(to: &saved) // The details API omits the memo in its response.
            Self.details(result).apply(to: &saved)
        }
        return saved
    }
}
