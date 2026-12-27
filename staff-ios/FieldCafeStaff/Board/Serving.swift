import Foundation

/// Only the checklist is split. The order still has a single price and quantity for the dish.
struct ServingChecklist: Codable, Equatable {
    var includedItems: [String] = []
    var checkOptions = false

    func validated() throws -> Self {
        let names = includedItems.map(\.trimmed)
        guard (checkOptions || !names.isEmpty), names.count <= 20,
              names.allSatisfy({ (1...40).contains($0.unicodeScalars.count) &&
                  $0.rangeOfCharacter(from: .controlCharacters) == nil }) else {
            throw CafeError.input("いつも付く品の名前は 1〜40 文字で入力してください。")
        }
        guard Set(names).count == names.count else {
            throw CafeError.input("同じメニューに同じ名前の品が重複しています。")
        }
        return Self(includedItems: names, checkOptions: checkOptions)
    }
}

extension BoardSettings {
    /// Replace one menu's checklist and leave every other menu as it is. An empty checklist removes it.
    mutating func setServing(_ checklist: ServingChecklist, for id: String) throws {
        var lists = servingChecklists ?? [:]
        lists[id] = checklist == ServingChecklist() ? nil : try checklist.validated()
        servingChecklists = lists
    }
}

struct ServingPart: Identifiable, Codable, Equatable {
    let id: String
    let name: String
    var served: Bool

    var isMain: Bool { id == "main" }
    func title(for item: Order.Item) -> String {
        if isMain { return item.title }
        return item.quantity == 1 ? name : "\(name) × \(item.quantity)"
    }
}

struct ServingMark: Codable, Equatable {
    let itemId: String
    let partId: String?
    let served: Bool
}

struct ServingPosition: Codable {
    let servedItemIds: [String]
    let servingParts: [String: [ServingPart]]?
}

extension Order {
    // New order notifications, POST /orders and older caches have no board positions.
    // Wait for a board read before treating a displayed line as a single dish.
    func requiringBoardRead() -> Self {
        guard servingParts == nil, open else { return self }
        var copy = self
        copy.servingUnavailable = true
        return copy
    }

    func parts(for item: Item) -> [ServingPart] { servingParts?[item.itemId] ?? [] }

    func progress(for item: Item) -> String? {
        let parts = parts(for: item)
        guard !parts.isEmpty else { return nil }
        return "\(parts.filter(\.served).count)/\(parts.count)"
    }

    /// Include plain items such as a separate drink in the final handover count.
    var remainingToServe: Int? {
        guard servingUnavailable != true, servingParts?.isEmpty == false else { return nil }
        return items.reduce(0) { count, item in
            let parts = parts(for: item)
            if parts.isEmpty { return count + (isServed(item) ? 0 : 1) }
            return count + parts.filter { !$0.served }.count
        }
    }

    func remainingOptions(for item: Item) -> [String] {
        let sides = Set(parts(for: item).filter { !$0.isMain }.map(\.name))
        return item.options.filter { !sides.contains($0) }
    }

    func isServed(_ item: Item) -> Bool {
        !item.itemId.isEmpty && servedItemIds.contains(item.itemId) && parts(for: item).allSatisfy(\.served)
    }

    func canCheck(_ item: Item, completing: Bool = false) -> Bool {
        guard !item.itemId.isEmpty, servingUnavailable != true,
              items.contains(where: { $0.itemId == item.itemId }) else { return false }
        // A projected handover can still be corrected until it is confirmed.
        return completing || (open && !(status == "picked_up" && isServed(item)))
    }

    func nextMark(for item: Item, partID: String?, completing: Bool = false) -> ServingMark? {
        guard canCheck(item, completing: completing) else { return nil }
        let parts = parts(for: item)
        if let partID {
            guard let part = parts.first(where: { $0.id == partID }) else { return nil }
            return ServingMark(itemId: item.itemId, partId: partID, served: !part.served)
        }
        guard parts.isEmpty else { return nil }
        // The dish may have been configured as a set on another device since our last poll.
        // Only servers predating servingParts need the whole-line request.
        return ServingMark(itemId: item.itemId, partId: servingParts == nil ? nil : "main", served: !isServed(item))
    }

    /// Project the outstanding taps on top of the last server response, without persisting them.
    mutating func preview(_ mark: ServingMark) {
        var complete = mark.served
        if let id = mark.partId, var parts = servingParts?[mark.itemId] {
            guard let index = parts.firstIndex(where: { $0.id == id }) else { return }
            parts[index].served = mark.served
            servingParts?[mark.itemId] = parts
            complete = parts.allSatisfy(\.served)
        } else if let id = mark.partId, id != "main" {
            return
        }
        servedItemIds.removeAll { $0 == mark.itemId }
        if complete { servedItemIds.append(mark.itemId) }
    }
}
