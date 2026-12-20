import SwiftUI

struct MenuEditor: View {
    private enum Page { case basic, choices, sale }
    private enum Sheet: String, Identifiable {
        case categories, choose, copy, presets
        var id: String { rawValue }
    }
    let item: MenuItem?
    @EnvironmentObject private var catalog: Catalog
    @Environment(\.dismiss) private var dismiss
    @State private var draft: MenuDraft
    @State private var page = Page.basic
    @State private var sheet: Sheet?
    @State private var presets: [OptionPreset] = []
    @State private var error: String?
    @State private var choicesError: String?
    @State private var busy = false
    @State private var loading = true

    init(item: MenuItem?) {
        self.item = item
        _draft = State(initialValue: MenuDraft(item))
    }

    var body: some View {
        StaffNavigation {
            VStack(spacing: 0) {
                Picker("編集項目", selection: $page) {
                    Text("基本").tag(Page.basic)
                    Text("選択肢").tag(Page.choices)
                    Text("公開・期間").tag(Page.sale)
                }.pickerStyle(.segmented).padding()
                if let error { Notice(error).padding(.horizontal).padding(.bottom, 8) }
                Form {
                    switch page {
                    case .basic: basic
                    case .choices: choices
                    case .sale: sale
                    }
                }.id(page)
            }
            .disabled(busy)
            .navigationTitle(item == nil ? "メニューを追加" : "メニューを編集")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { CancelButton().disabled(busy) }
                ToolbarItem(placement: .confirmationAction) {
                    if busy { ProgressView() }
                    else {
                        Button("保存") { Task { await save() } }.keyboardShortcut(.return, modifiers: .command)
                            .disabled(loading)
                    }
                }
            }
            .task { await load() }
            .interactiveDismissDisabled(busy || draft.name != (item?.name ?? ""))
            .sheet(item: $sheet) { target in
                switch target {
                case .categories: CategoryEditor { renamed, added in
                    draft.category = added ?? renamed[draft.category] ?? draft.category
                }
                case .choose: categoryPicker
                case .copy: copyPicker
                case .presets: PresetList(onUpdate: { presets = $0 })
                }
            }
        }
    }

    private var basic: some View {
        Group {
            Section("メニュー名") { TextField("例　カフェラテ", text: $draft.name) }
            Section("価格") {
                HStack {
                    TextField("0", text: $draft.price).keyboardType(.staffDigits)
                    Text("円").foregroundStyle(.secondary)
                }
            }
            Section("カテゴリ") {
                Button { sheet = .choose } label: {
                    HStack {
                        Text(draft.category.nonBlank ?? "カテゴリなし").foregroundStyle(.primary)
                        Spacer()
                        Image(systemName: "chevron.down").font(.caption)
                    }.contentShape(Rectangle())
                }
                Button("カテゴリを整理") { sheet = .categories }
            }
            Section("説明") {
                TextEditor(text: $draft.description).frame(minHeight: 90).accessibilityLabel("説明")
            }
        }
    }

    private var sale: some View {
        Group {
            Section {
                Toggle("お客さまのメニューに公開", isOn: $draft.published)
            }
            Section {
                day("販売開始日", value: $draft.sale.start)
                day("販売終了日", value: $draft.sale.lastDay)
            } header: { Text("販売期間") }
            footer: { Text("日本時間で開始日の 0 時から終了日の終わりまで販売します。日付を指定しない場合は制限しません。") }
        }
    }

    private func day(_ label: String, value: Binding<Date?>) -> some View {
        Group {
            Toggle(label, isOn: Binding(get: { value.wrappedValue != nil },
                                       set: { value.wrappedValue = $0 ? Japan.calendar.startOfDay(for: Date()) : nil }))
            if value.wrappedValue != nil {
                DatePicker(label, selection: Binding(get: { value.wrappedValue ?? Date() },
                                                     set: { value.wrappedValue = Japan.calendar.startOfDay(for: $0) }),
                           displayedComponents: .date)
            }
        }
    }

    @ViewBuilder private var choices: some View {
        if loading { ProgressView() }
        else if let choicesError {
            Notice(choicesError) { Task { await load() } }
            Text("基本情報は保存できます。種類と選択肢は今の設定を残します。").font(.footnote)
        } else {
            if catalog.items.contains(where: { $0.id != item?.id }) {
                Button { sheet = .copy } label: { Label("ほかのメニューから写す", systemImage: "doc.on.doc") }
            }
            Section {
                ForEach($draft.variants) { $row in
                    let variantID = row.id
                    HStack {
                        TextField("種類名", text: $row.name)
                        TextField("同じ価格", text: $row.price).keyboardType(.staffDigits)
                            .multilineTextAlignment(.trailing).frame(maxWidth: 100)
                        Text("円").foregroundStyle(.secondary)
                        RemoveButton(label: "種類を削除") { draft.variants.removeAll { $0.id == variantID } }
                    }
                }
                .onMove { draft.variants.move(fromOffsets: $0, toOffset: $1) }
                Button { draft.variants.append(VariantDraft()) } label: { Label("種類を追加", systemImage: "plus") }
            } header: { Text("サイズ・種類") }
            footer: { Text("価格が空欄の種類には、基本の価格を使います。") }

            Section("選択肢セット") {
                ForEach(presets) { preset in
                    let selected = draft.groups.contains { $0.presetId == preset.id }
                    Button { draft.toggle(preset) } label: {
                        HStack {
                            Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                                .foregroundStyle(selected ? Color.accentColor : Color.secondary)
                            Text(preset.name)
                            Spacer()
                            Text("\(preset.optionGroups.count) 組").font(.caption).foregroundStyle(.secondary)
                        }.contentShape(Rectangle())
                    }.buttonStyle(.plain).accessibilityAddTraits(selected ? .isSelected : [])
                }
                ForEach(draft.groups.filter { group in
                    group.presetId != nil && !presets.contains { $0.id == group.presetId }
                }) { group in
                    HStack {
                        Text(group.name)
                        Spacer()
                        Button("外す") { draft.groups.removeAll { $0.id == group.id } }
                    }
                }
                Button("セットを作る・直す") { sheet = .presets }
            }
            GroupEditor(groups: $draft.groups)
        }
    }

    private var categoryPicker: some View {
        var seen = Set<String>()
        let names = (catalog.categories.map(\.name) + catalog.items.compactMap(\.category) + [draft.category])
            .compactMap(\.nonBlank).filter { seen.insert($0).inserted }
        return StaffNavigation {
            List([""] + names, id: \.self) { name in
                Button {
                    draft.category = name
                    sheet = nil
                } label: {
                    HStack {
                        Text(name.nonBlank ?? "カテゴリなし")
                        Spacer()
                        if draft.category == name { Image(systemName: "checkmark").foregroundStyle(.tint) }
                    }.frame(minHeight: 40).contentShape(Rectangle())
                }.buttonStyle(.plain)
            }
            .navigationTitle("カテゴリを選択").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { CancelButton() } }
        }
    }

    private var copyPicker: some View {
        StaffNavigation {
            List(catalog.items.filter { $0.id != item?.id }) { source in
                Button {
                    sheet = nil
                    Task { await copy(source) }
                } label: {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(source.name)
                        Text("\(source.section) · \(yen(source.price))").font(.caption).foregroundStyle(.secondary)
                    }.frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
                }.buttonStyle(.plain)
            }
            .navigationTitle("種類・選択肢を写す").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { CancelButton() } }
        }
    }

    private func fetchChoices(_ id: String) async throws -> ([EditableVariant], [EditableGroup]) {
        async let variants: [EditableVariant] = catalog.client.get("/v1/menu/items/\(id)/variants")
        async let choices: [EditableGroup] = catalog.client.get("/v1/menu/items/\(id)/selections")
        return try await (variants, choices)
    }

    private func load() async {
        loading = true
        defer { loading = false }
        async let sets: Presets? = try? catalog.client.get("/v1/menu/option-presets")
        if let item {
            do {
                let (variants, groups) = try await fetchChoices(item.id)
                draft.setVariants(variants)
                draft.setGroups(groups)
                choicesError = nil
            } catch { choicesError = message(for: error) }
        }
        presets = await sets?.items ?? []
    }

    private func copy(_ source: MenuItem) async {
        busy = true
        defer { busy = false }
        do {
            let (variants, groups) = try await fetchChoices(source.id)
            draft.copy(from: source, variants: variants, groups: groups)
            error = nil
        } catch { self.error = message(for: error) }
    }

    private func save() async {
        guard !busy, !loading else { return }
        busy = true
        defer { busy = false }
        do {
            let path = "/v1/menu/items" + (item.map { "/\($0.id)" } ?? "")
            let saved: MenuItem = try await catalog.client.send(item == nil ? "POST" : "PATCH", path, draft.change())
            catalog.replace(saved)
            dismiss()
            await catalog.reload()
        } catch { self.error = message(for: error) }
    }
}
