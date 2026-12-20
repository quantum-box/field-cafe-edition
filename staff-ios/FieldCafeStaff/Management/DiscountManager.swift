import SwiftUI

struct DiscountManager: View {
    @EnvironmentObject private var pad: OrderPad
    @EnvironmentObject private var board: LiveBoard
    @State private var editing: DiscountRule?

    var body: some View {
        StaffNavigation {
            List {
                StorePicker()
                if let error = pad.discountError {
                    Notice(error) { Task { try? await pad.loadDiscounts(store: board.store?.id) } }
                } else if let catalog = pad.discounts, catalog.storeId == (board.store?.id ?? "") {
                    Button { editing = DiscountRule() } label: { Label("割引を登録", systemImage: "plus") }
                    ForEach(catalog.rules) { rule in
                        Button { editing = rule } label: {
                            VStack(alignment: .leading, spacing: 5) {
                                ValueRow(rule.name, rule.active ? rule.benefit : "停止中")
                                Text(catalog.conditions(rule)).font(.subheadline).foregroundStyle(.secondary)
                            }.padding(.vertical, 4)
                        }.foregroundStyle(.primary)
                    }
                } else { ProgressView() }
            }
            .navigationTitle("割引管理").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { CloseButton() } }
            .task { try? await pad.loadDiscounts(store: board.store?.id) }
            .refreshable { try? await pad.loadDiscounts(store: board.store?.id) }
            .sheet(item: $editing) { rule in
                if let catalog = pad.discounts { DiscountEditor(rule: rule, catalog: catalog) }
            }
        }
    }
}

private struct DiscountEditor: View {
    let catalog: DiscountCatalog
    @EnvironmentObject private var pad: OrderPad
    @EnvironmentObject private var board: LiveBoard
    @Environment(\.dismiss) private var dismiss
    @State private var rule: DiscountRule
    @State private var amount: String
    @State private var minimum: String
    @State private var saving = false
    @State private var error: String?

    init(rule: DiscountRule, catalog: DiscountCatalog) {
        self.catalog = catalog
        _rule = State(initialValue: rule)
        _amount = State(initialValue: rule.value > 0 ? String(rule.value) : "")
        _minimum = State(initialValue: rule.minimumYen > 0 ? String(rule.minimumYen) : "")
    }

    private var draft: DiscountRule {
        var result = rule
        result.name = rule.name.trimmed
        result.value = wholeYen(amount) ?? 0
        result.minimumYen = minimum.trimmed.isEmpty ? 0 : wholeYen(minimum) ?? -1
        return result
    }

    var body: some View {
        StaffNavigation {
            Form {
                Section {
                    TextField("割引名（60文字まで）", text: $rule.name)
                    Toggle("注文入力に表示", isOn: $rule.active)
                }
                Section("割引内容") {
                    Picker("方式", selection: $rule.kind) {
                        Text("定額").tag(DiscountRule.Kind.fixed)
                        Text("定率").tag(DiscountRule.Kind.percent)
                    }.pickerStyle(.segmented)
                    HStack {
                        TextField(rule.kind == .fixed ? "割引額" : "割引率（1〜100）", text: $amount)
                        Text(rule.kind == .fixed ? "円" : "%")
                    }.keyboardType(.staffDigits)
                    HStack {
                        TextField("対象商品の最低小計（任意）", text: $minimum)
                        Text("円以上")
                    }.keyboardType(.staffDigits)
                }
                Section("適用条件") {
                    Picker("対象", selection: $rule.scope) {
                        ForEach(DiscountRule.Scope.allCases, id: \.self) { Text($0.label).tag($0) }
                    }.onChange(of: rule.scope) { _ in rule.targets = [] }
                    if rule.scope != .all {
                        selection("対象の" + rule.scope.label, catalog.choices(rule.scope), $rule.targets,
                                  scope: rule.scope)
                    }
                    selection("除外する商品", catalog.products, $rule.excludedProducts)
                    if rule.scope == .product && !Set(rule.targets).isDisjoint(with: rule.excludedProducts) {
                        Notice("同じ商品を対象と除外の両方に指定できません。")
                    } else if rule.scope != .all && rule.targets.isEmpty {
                        Text("対象を1件以上選んでください。").foregroundStyle(.secondary)
                    } else {
                        Text(catalog.conditions(draft)).foregroundStyle(.secondary)
                        if rule.scope != .variant {
                            let included = catalog.eligibleProducts(for: rule)
                            NavigationLink {
                                List(included) { Text($0.name) }
                                    .navigationTitle("対象商品")
                            } label: { ValueRow("対象商品を確認", "\(included.count)件") }
                            .disabled(included.isEmpty)
                        }
                    }
                }
                if let error { Notice(error) }
            }
            .disabled(saving)
            .navigationTitle(rule.id.isEmpty ? "割引を登録" : "割引を編集")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { CancelButton().disabled(saving) }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") { Task { await save() } }.disabled(saving || !draft.valid)
                }
            }
            .interactiveDismissDisabled(saving)
        }
    }

    private func selection(_ title: String, _ choices: [DiscountCatalog.Choice], _ ids: Binding<[String]>,
                           scope: DiscountRule.Scope = .product) -> some View {
        NavigationLink {
            DiscountTargets(title: title, choices: choices, scope: scope, ids: ids)
        } label: { ValueRow(title, "\(ids.wrappedValue.count)件") }
    }

    private func save() async {
        guard !saving, draft.valid else { return }
        guard catalog.storeId == (board.store?.id ?? "") else { error = "店舗を選び直してください。"; return }
        saving = true
        defer { saving = false }
        do {
            try await pad.loadDiscounts(store: board.store?.id, saving: draft)
            dismiss()
        } catch { self.error = message(for: error) }
    }
}

private struct DiscountTargets: View {
    let title: String
    let choices: [DiscountCatalog.Choice]
    let scope: DiscountRule.Scope
    @Binding var ids: [String]
    @State private var search = ""

    private var emptyMessage: String {
        switch scope {
        case .variant:
            return "対象にできる種類がありません。メニューの編集画面で「選択肢」の「サイズ・種類」に登録してください。選択肢セットは割引の対象にできません。"
        case .category:
            return "対象にできるカテゴリがありません。メニューの編集画面で商品にカテゴリを設定してください。"
        case .product, .all:
            return "対象にできる商品がありません。"
        }
    }

    var body: some View {
        let filtered = choices.filter { search.isEmpty || MenuSearch($0.name).matches(search) }
        List {
            if filtered.isEmpty {
                Text(choices.isEmpty ? emptyMessage : "検索に一致する項目がありません。")
                    .foregroundStyle(.secondary)
            }
            ForEach(ids.filter { id in !choices.contains { $0.id == id } }, id: \.self) { id in
                Button("登録解除済みの項目を外す") { ids.removeAll { $0 == id } }
            }
            ForEach(filtered) { option in
                let selected = ids.contains(option.id)
                Button {
                    if selected { ids.removeAll { $0 == option.id } }
                    else { ids.append(option.id) }
                } label: {
                    HStack {
                        Text(option.name).foregroundStyle(.primary)
                        Spacer()
                        if selected { Image(systemName: "checkmark") }
                    }
                }.accessibilityAddTraits(selected ? .isSelected : []).disabled(!selected && ids.count >= 500)
            }
        }.navigationTitle(title).searchable(text: $search, prompt: "名前で検索")
    }
}
