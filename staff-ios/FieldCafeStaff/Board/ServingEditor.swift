import SwiftUI

extension Product {
    // Order lines use the storefront ID even when the staff catalog uses the master ID.
    var servingProductID: String? {
        soldAs?.nonBlank ?? (id.hasPrefix("prod_") ? nil : id.nonBlank)
    }
}

extension MenuItem {
    /// Nil until the menu is first published or sold.
    var servingProductID: String? {
        storefrontProductId?.nonBlank ?? (id.hasPrefix("prod_") ? nil : id.nonBlank)
    }
}

struct ServingEditor: View {
    @EnvironmentObject private var catalog: Catalog
    @Binding var checklists: [String: ServingChecklist]
    @FocusState.Binding var focused: BoardField?

    private var products: [Product] {
        var seen = Set<String>()
        return catalog.products.filter { product in
            guard let id = product.servingProductID else { return false }
            return seen.insert(id).inserted
        }
    }

    var body: some View {
        let choices = products.filter { checklists[$0.servingProductID ?? ""] == nil }
        Section {
            ForEach(checklists.keys.sorted(), id: \.self) { id in
                let name = products.first(where: { $0.servingProductID == id })?.name
                    ?? catalog.items.first(where: { $0.storefrontProductId == id })?.name
                    ?? "メニューにない商品"
                if let checklist = checklists[id] {
                    ServingFields(productID: id, product: name, title: name, checklist: Binding(
                        get: { checklists[id] ?? checklist },
                        set: { updated in
                            if updated.includedItems.isEmpty && !updated.checkOptions {
                                checklists.removeValue(forKey: id)
                            } else {
                                checklists[id] = updated
                            }
                        }
                    ), focused: $focused)
                }
            }
            if catalog.menuError != nil {
                Notice("メニューを読み込めませんでした。") { Task { await catalog.reload() } }
            } else if catalog.loading && products.isEmpty {
                ProgressView("メニューを読み込んでいます")
            } else if !choices.isEmpty && checklists.count < 500 {
                NavigationLink {
                    ServingMenuPicker(choices: choices) { id in
                        checklists[id] = ServingChecklist(includedItems: [""])
                    }
                } label: { Label("メニューを選ぶ", systemImage: "plus") }
            } else if checklists.isEmpty {
                Text("追加できるメニューがありません。").foregroundStyle(.secondary)
            }
        } header: {
            Text("提供チェック")
        } footer: {
            Text("いつも一緒に出す前菜やパンをメニューごとに登録します。注文金額や在庫は変わりません。")
        }
    }
}

struct ServingFields: View {
    let productID: String
    let product: String
    let title: String
    @Binding var checklist: ServingChecklist
    @FocusState.Binding var focused: BoardField?

    // Always read the current draft, including when the keyboard sends several
    // edits before SwiftUI draws the next frame or a row is being removed.
    private func name(at index: Int) -> Binding<String> {
        Binding(
            get: { checklist.includedItems.indices.contains(index) ? checklist.includedItems[index] : "" },
            set: { value in
                guard checklist.includedItems.indices.contains(index) else { return }
                checklist.includedItems[index] = value
            }
        )
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(title).font(.headline)
                Spacer()
                Button {
                    checklist.includedItems.append("")
                } label: {
                    Label("品を足す", systemImage: "plus").frame(minHeight: 44)
                }
                .font(.subheadline).buttonStyle(.borderless)
                .disabled(checklist.includedItems.count >= 20)
            }
            ForEach(checklist.includedItems.indices, id: \.self) { index in
                Divider()
                HStack {
                    TextField("いつも付く品の名前", text: name(at: index))
                        .focused($focused, equals: .includedItem(productID, index))
                        .submitLabel(.done)
                        .onSubmit { focused = nil }
                        .disableAutocorrection(true)
                        .accessibilityLabel("\(product)に付く品 \(index + 1)")
                    Button(role: .destructive) {
                        focused = nil
                        checklist.includedItems.remove(at: index)
                    } label: {
                        Image(systemName: "minus.circle").frame(width: 44, height: 44)
                    }
                    .buttonStyle(.borderless)
                    .accessibilityLabel("\(product)に付く品 \(index + 1) を削除")
                }
            }
            Divider()
            Toggle("選んだオプションも一つずつチェック", isOn: Binding(
                get: { checklist.checkOptions },
                set: { on in
                    focused = nil
                    var updated = checklist
                    updated.checkOptions = on
                    updated.includedItems.removeAll { $0.trimmed.isEmpty }
                    checklist = updated
                }
            ))
            .font(.subheadline)
            .frame(minHeight: 44)
            if checklist != ServingChecklist(), let problem = validationMessage {
                Text(problem).font(.footnote).foregroundStyle(.red)
            }
        }
    }

    private var validationMessage: String? {
        do {
            _ = try checklist.validated()
            return nil
        } catch { return message(for: error) }
    }
}

private struct ServingMenuPicker: View {
    let choices: [Product]
    let choose: (String) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        SearchPicker(items: choices, prompt: "メニューを検索", name: \.name,
                     detail: { "\($0.category) · \(yen($0.price))" }) { product in
            guard let id = product.servingProductID else { return }
            dismiss()
            choose(id)
        }
        .navigationTitle("メニューを選ぶ")
        .navigationBarTitleDisplayMode(.inline)
    }
}
