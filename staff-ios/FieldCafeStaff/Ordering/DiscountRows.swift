import SwiftUI

struct DiscountRows: View {
    let search: String
    let showEmpty: Bool
    @EnvironmentObject private var pad: OrderPad
    @EnvironmentObject private var board: LiveBoard
    @State private var replacing: DiscountRule?

    var body: some View {
        if let catalog = pad.discounts, catalog.storeId == (board.store?.id ?? "") {
            let rules = catalog.visibleRules(matching: search)
            if showEmpty || !rules.isEmpty {
                Section("割引") {
                    if rules.isEmpty { Text("表示できる割引がありません").foregroundStyle(.secondary) }
                    ForEach(rules) { rule in
                        let quote = catalog.quote(rule, lines: pad.draft.lines)
                        let selected = pad.applied?.rule == rule
                        Button {
                            if selected { pad.draft.discount = nil }
                            else if pad.draft.discount == nil { select(rule, from: catalog) }
                            else { replacing = rule }
                        } label: {
                            HStack {
                                Image(systemName: selected ? "checkmark.circle.fill" : "tag").foregroundStyle(.tint)
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(rule.name + "　" + rule.benefit).font(.body.weight(.medium))
                                    Text(catalog.conditions(rule)).font(.caption).foregroundStyle(.secondary)
                                    Text(quote.status).font(.subheadline.monospacedDigit())
                                }
                                Spacer()
                                if selected { Text("外す").foregroundStyle(.tint) }
                            }.contentShape(Rectangle()).padding(.vertical, 4)
                        }
                        .accessibilityIdentifier("discount." + rule.id)
                        .buttonStyle(.plain).disabled(quote.amount == 0)
                    }
                }
                .confirmationDialog("適用中の割引を変更しますか？", isPresented: Binding(
                    get: { replacing != nil }, set: { if !$0 { replacing = nil } }
                ), titleVisibility: .visible, presenting: replacing) { rule in
                    Button("変更する") { select(rule, from: catalog) }
                    Button("キャンセル", role: .cancel) {}
                } message: { rule in
                    let amount = catalog.quote(rule, lines: pad.draft.lines).amount
                    Text("\(pad.applied?.rule.name ?? "") → \(rule.name)\n合計 \(yen(pad.payable)) → \(yen(pad.draft.total - amount))")
                }
            }
        } else if showEmpty {
            if let error = pad.discountError {
                Notice(error) { Task { try? await pad.loadDiscounts(store: board.store?.id) } }
            } else { ProgressView() }
        }
    }

    private func select(_ rule: DiscountRule, from catalog: DiscountCatalog) {
        guard catalog.storeId == (board.store?.id ?? ""), pad.discounts?.rules.contains(rule) == true,
              catalog.quote(rule, lines: pad.draft.lines).amount > 0 else { return }
        pad.discountNotice = nil
        pad.draft.discount = DiscountSelection(store: catalog.storeId, id: rule.id, revision: rule.revision)
    }
}
