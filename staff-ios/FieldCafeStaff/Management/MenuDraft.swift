import Foundation

struct EditableVariant: Decodable, Equatable {
    let id: String
    let name: String
    let code: String
    let status: String
    let unitAmount: Int?
}

struct EditableGroup: Decodable, Equatable {
    struct Option: Decodable, Equatable {
        let id: String?
        let name: String
        let priceDelta: Int
        let currency: String?
        let status: String?
    }
    let id: String?
    let name: String
    let selectionType: String
    let minSelect: Int
    let maxSelect: Int
    let status: String?
    let presetId: String?
    let options: [Option]
}

struct OptionPreset: Decodable, Identifiable, Equatable {
    let id: String
    let name: String
    let optionGroups: [EditableGroup]
    let productCount: Int?
    var summary: String {
        optionGroups.map { group in
            let options = group.options.map { option in
                let value = option.priceDelta
                return option.name + (value == 0 ? "" : " \(value > 0 ? "+" : "")\(value)円")
            }
            return group.name + "　" + options.joined(separator: "・")
        }.joined(separator: "\n")
    }
}

struct Presets: Decodable { let items: [OptionPreset] }

struct VariantDraft: Identifiable, Equatable {
    let id = UUID()
    var source: EditableVariant?
    var name = ""
    var price = ""

    init(_ variant: EditableVariant? = nil, price base: Int? = nil, copying: Bool = false) {
        guard let variant else { return }
        source = copying ? nil : variant
        name = variant.name
        if let amount = variant.unitAmount, amount != base { price = String(amount) }
    }

    struct Input: Encodable {
        let id: String?
        let code: String?
        let name: String
        let price: Int?
        let status: String
    }

    func input() throws -> Input {
        guard let name = name.nonBlank else { throw CafeError.input("種類の名前を入力してください。") }
        let amount = wholeYen(price)
        if price.nonBlank != nil && amount == nil { throw CafeError.input("種類の価格は 0 円以上の整数で入力してください。") }
        return Input(id: source?.id, code: source?.code, name: name, price: amount, status: "ACTIVE")
    }
}

struct OptionDraft: Identifiable, Equatable {
    let id = UUID()
    var source: EditableGroup.Option?
    var name = ""
    var delta = ""

    struct Input: Encodable {
        let id: String?
        let name: String
        let priceDelta: Int
        let currency: String?
        let status: String?
    }

    func input() throws -> Input {
        guard let name = name.nonBlank else { throw CafeError.input("選択肢の名前を入力してください。") }
        guard let price = wholeYen(delta.nonBlank ?? "0", signed: true)
        else { throw CafeError.input("選択肢の差額は整数で入力してください。") }
        return Input(id: source?.id, name: name, priceDelta: price, currency: source?.currency, status: source?.status)
    }
}

struct GroupDraft: Identifiable, Equatable {
    let id = UUID()
    var source: EditableGroup?
    var presetId: String?
    var name = ""
    var required = false
    var multiple = false
    var options = [OptionDraft()]
    private var minimum = 0
    private var limit: Int?

    init() {}

    init(_ group: EditableGroup, copying: Bool = false, preset: String? = nil) {
        source = copying ? nil : group
        presetId = preset ?? group.presetId?.nonBlank
        name = group.name
        multiple = group.selectionType == "multiple"
        minimum = group.minSelect
        required = minimum > 0
        if multiple && group.maxSelect > 0 && group.maxSelect < group.options.count { limit = group.maxSelect }
        options = group.options.map {
            OptionDraft(source: copying ? nil : $0, name: $0.name, delta: $0.priceDelta == 0 ? "" : String($0.priceDelta))
        }
    }

    static var temperature: GroupDraft {
        var group = GroupDraft()
        group.name = "温度"
        group.required = true
        group.options = [OptionDraft(name: "HOT"), OptionDraft(name: "ICE")]
        return group
    }

    struct Input: Encodable {
        let id: String?
        let name: String
        let options: [OptionDraft.Input]
        var presetId: String?
        var status: String?
        var selectionType: String?
        var required: Bool?
        var minSelect: Int?
        var maxSelect: Int?
    }

    func input() throws -> Input {
        if let presetId { return Input(id: source?.id, name: name.trimmed, options: [], presetId: presetId) }
        guard let name = name.nonBlank, !options.isEmpty else {
            throw CafeError.input("まとまりの名前と選択肢を 1 つ以上入力してください。")
        }
        let min = required ? (multiple ? max(1, minimum) : 1) : 0
        guard min <= options.count else { throw CafeError.input("必要な個数以上の選択肢を入力してください。") }
        return Input(id: source?.id, name: name, options: try options.map { try $0.input() },
                     status: source?.status, selectionType: multiple ? "multiple" : "single", required: required,
                     minSelect: min, maxSelect: multiple ? limit.map { Swift.min($0, options.count) } : nil)
    }
}

struct SaleWindow: Equatable {
    var start: Date?
    var lastDay: Date?

    init(_ item: MenuItem? = nil) {
        let calendar = Japan.calendar
        start = item?.saleStartsAt.flatMap(Japan.date).map { calendar.startOfDay(for: $0) }
        lastDay = item?.saleEndsAt.flatMap(Japan.date).map { calendar.startOfDay(for: $0.addingTimeInterval(-1)) }
    }

    var startsAt: String? { start.map { Japan.day($0) + "T00:00:00+09:00" } }
    var endsAt: String? { lastDay.map { Japan.day($0.addingTimeInterval(86_400)) + "T00:00:00+09:00" } }
}

struct MenuChange: Encodable {
    let name: String
    let price: Int
    let description: String?
    let category: String?
    let published: Bool
    var variants: [VariantDraft.Input]?
    var optionGroups: [GroupDraft.Input]?
    // The API distinguishes omitted (preserve exact timestamps) and null (remove the bound).
    var saleStartsAt: String??
    var saleEndsAt: String??
}

extension MenuItem {
    static func copySources(_ items: [MenuItem], excluding current: String?) -> [MenuItem] {
        var seen = Set<String>()
        return items.filter {
            $0.id != current && $0.id.nonBlank != nil && $0.name.nonBlank != nil && seen.insert($0.id).inserted
        }
    }
}

struct MenuDraft: Equatable {
    var name = ""
    var price = ""
    var category = ""
    var description = ""
    var published = false
    var sale = SaleWindow()
    var variants: [VariantDraft] = []
    var groups: [GroupDraft] = []
    private(set) var original: MenuItem?
    private var savedVariants: [VariantDraft] = []
    private var savedGroups: [GroupDraft] = []

    init(_ item: MenuItem? = nil) {
        guard let item else { return }
        original = item
        name = item.name
        price = String(item.price)
        category = item.category ?? ""
        description = item.description ?? ""
        published = item.published
        sale = SaleWindow(item)
    }

    mutating func setVariants(_ rows: [EditableVariant]) {
        savedVariants = rows.filter { $0.status == "ACTIVE" }.map { VariantDraft($0, price: original?.price) }
        variants = savedVariants
    }

    mutating func setGroups(_ rows: [EditableGroup]) {
        savedGroups = rows.map { GroupDraft($0) }
        groups = savedGroups
    }

    mutating func copy(from source: MenuItem, variants rows: [EditableVariant], groups choices: [EditableGroup]) {
        for row in rows where row.status == "ACTIVE" && !variants.contains(where: { $0.name.trimmed == row.name.trimmed }) {
            variants.append(VariantDraft(row, price: source.price, copying: true))
        }
        for group in choices where !groups.contains(where: { $0.name.trimmed == group.name.trimmed }) {
            groups.append(GroupDraft(group, copying: true))
        }
    }

    mutating func toggle(_ preset: OptionPreset) {
        if groups.contains(where: { $0.presetId == preset.id }) {
            groups.removeAll { $0.presetId == preset.id }
        } else {
            groups += preset.optionGroups.map { GroupDraft($0, copying: true, preset: preset.id) }
        }
    }

    func change() throws -> MenuChange {
        guard let name = name.nonBlank else { throw CafeError.input("メニュー名を入力してください。") }
        guard let amount = wholeYen(price) else { throw CafeError.input("価格は 0 円以上の整数で入力してください。") }
        var change = MenuChange(name: name, price: amount, description: description.nonBlank, category: category.nonBlank,
                                published: published)
        if let from = sale.start, let to = sale.lastDay, Japan.day(from) > Japan.day(to) {
            throw CafeError.input("販売終了日が開始日より前です。")
        }
        let initial = SaleWindow(original)
        if sale.start != initial.start { change.saleStartsAt = .some(sale.startsAt) }
        if sale.lastDay != initial.lastDay { change.saleEndsAt = .some(sale.endsAt) }
        if groups != savedGroups { change.optionGroups = try groups.map { try $0.input() } }
        if variants != savedVariants || (amount != original?.price && variants.contains { $0.price.trimmed.isEmpty }) {
            let retained = Set(variants.compactMap(\.source?.id))
            let removed = savedVariants.compactMap(\.source).filter { !retained.contains($0.id) }
            change.variants = try variants.map { try $0.input() } + removed.map {
                VariantDraft.Input(id: $0.id, code: $0.code, name: $0.name, price: $0.unitAmount, status: "ARCHIVED")
            }
        }
        return change
    }
}
