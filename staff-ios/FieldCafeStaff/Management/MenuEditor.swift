import SwiftUI

struct MenuEditor: View {
    private enum Page { case basic, choices, sale }
    private enum Sheet: String, Identifiable {
        case categories, choose, copy, presets, photoImport
        var id: String { rawValue }
    }
    let item: MenuItem?
    @EnvironmentObject private var catalog: Catalog
    @EnvironmentObject private var board: LiveBoard
    @Environment(\.dismiss) private var dismiss
    @State private var draft: MenuDraft
    @State private var page = Page.basic
    @State private var sheet: Sheet?
    @State private var presets: [OptionPreset] = []
    @State private var error: String?
    @State private var choicesError: String?
    @State private var variantsError: String?
    @State private var presetsError: String?
    @State private var copyNote: String?
    @State private var presetNote: String?
    // Nil when the settings could not be read or the server has no checklists.
    @State private var savedServing: ServingChecklist?
    @State private var serving = ServingChecklist()
    @State private var servingError: String?
    @State private var savedItem: MenuItem?
    @FocusState private var focused: BoardField?
    @State private var busy = false
    @State private var loading = true

    init(item: MenuItem?) {
        self.item = item
        _draft = State(initialValue: MenuDraft(item))
    }

    var body: some View {
        StaffNavigation {
            VStack(spacing: 0) {
                if savedItem == nil {
                    Picker("編集項目", selection: $page) {
                        Text("基本").tag(Page.basic)
                        Text("選択肢").tag(Page.choices)
                        Text("公開・期間").tag(Page.sale)
                    }.pickerStyle(.segmented).padding()
                }
                if let error { Notice(error).padding(.horizontal).padding(.bottom, 8) }
                Form {
                    // The menu itself is already saved. Only the checklist is left to retry.
                    if savedItem != nil { servingSection }
                    else {
                        switch page {
                        case .basic: basic
                        case .choices: choices
                        case .sale: sale
                        }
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
                            .disabled(loading || updatingAvailability)
                    }
                }
            }
            .task { if loading { await load() } }
            .interactiveDismissDisabled(busy || draft.name != (item?.name ?? "") || servingChanged)
            .sheet(item: $sheet) { target in
                switch target {
                case .categories: CategoryEditor { renamed, added in
                    draft.category = added ?? renamed[draft.category] ?? draft.category
                }
                case .photoImport: MenuImport()
                case .choose: categoryPicker
                case .copy: copyPicker
                case .presets: PresetList { presets = $0; presetsError = nil }
                }
            }
        }
    }

    private var updatingAvailability: Bool {
        item?.storefrontProductId.map(catalog.updatingAvailability) ?? false
    }

    private var basic: some View {
        Group {
            if let id = item?.storefrontProductId?.nonBlank {
                Section {
                    AvailabilityToggle(id: id)
                } header: { Text("今日の販売") }
                footer: { Text("売り切れを切り替えると、注文画面にすぐに反映されます。") }
            }
            if item == nil {
                Section {
                    Button { sheet = .photoImport } label: {
                        Label("メニュー表の写真からまとめて追加", systemImage: "doc.viewfinder")
                    }
                } footer: { Text("商品ごとの写真は、メニューを保存したあとに追加できます。") }
            }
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
            servingSection
            Section("説明") {
                TextEditor(text: $draft.description).frame(minHeight: 90).accessibilityLabel("説明")
            }
            if let item {
                let current = catalog.items.first { $0.id == item.id } ?? item
                MenuPhotoSection(current: current, busy: $busy, error: $error)
            }
        }
    }

    private var servingChanged: Bool { savedServing.map { $0 != serving } ?? false }
    /// Order lines carry the storefront ID, which a menu gets when it is first published.
    private var canSetServing: Bool { (savedItem ?? item)?.servingProductID != nil || draft.published }

    @ViewBuilder private var servingSection: some View {
        if let servingError {
            Section("提供チェック") {
                Notice("いつも付く品を読み込めませんでした。\(servingError)") { Task { await load(retrying: true) } }
            }
        } else if savedServing != nil {
            Section {
                if canSetServing {
                    ServingFields(productID: item?.id ?? "new", product: draft.name.nonBlank ?? "メニュー",
                                  title: "いつも付く品", checklist: $serving, focused: $focused)
                } else {
                    Text("「公開・期間」でメニューに公開すると登録できます。").foregroundStyle(.secondary)
                }
            } header: { Text("提供チェック") }
            footer: { Text("前菜やパンなど、いつも一緒に出す品を注文ボードで一つずつチェックできます。注文金額や在庫は変わりません。") }
        }
    }

    private var sale: some View {
        Group {
            Section {
                Toggle("お客さまのメニューに公開", isOn: $draft.published)
            }
            SalePeriodEditor(sale: $draft.sale)
        }
    }

    private var copySources: [MenuItem] { MenuItem.copySources(catalog.items, excluding: item?.id) }

    @ViewBuilder private var choices: some View {
        if loading { ProgressView("選択肢を読み込み中…") }
        else {
            if variantsError == nil, choicesError == nil, !copySources.isEmpty {
                Section {
                    Button { sheet = .copy } label: { Label("ほかのメニューから写す", systemImage: "doc.on.doc") }
                } footer: {
                    if let copyNote { Text(copyNote) }
                }
            }
            if let variantsError {
                loadNotice("種類", variantsError)
            } else { variants }
            if let choicesError {
                loadNotice("選択肢", choicesError)
            } else {
                if let presetsError { loadNotice("選択肢セット", presetsError) }
                presetPicker
                GroupEditor(groups: $draft.groups)
            }
        }
    }

    private func loadNotice(_ title: String, _ error: String) -> some View {
        Section {
            Notice("\(title)を読み込めませんでした。\(error)") { Task { await load(retrying: true) } }
        } footer: {
            Text("ほかの項目は編集できます。読み込めなかった設定は変更しません。")
        }
    }

    private var variants: some View {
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
    }

    private var presetPicker: some View {
        Section {
            ForEach(presets) { preset in
                let selected = draft.groups.contains { $0.presetId == preset.id }
                Button {
                    draft.toggle(preset)
                    presetNote = selected ? "保存すると「\(preset.name)」を外します。" : "保存すると「\(preset.name)」が付きます。"
                } label: {
                    HStack {
                        Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                            .foregroundStyle(selected ? Color.accentColor : Color.secondary)
                        VStack(alignment: .leading, spacing: 3) {
                            Text(preset.name)
                            Text(preset.optionGroups.map(\.name).joined(separator: "・"))
                                .font(.caption).foregroundStyle(.secondary).lineLimit(2)
                        }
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
        } header: { Text("選択肢セット") }
        footer: {
            Text(presetNote ?? "セットの内容を変更すると、使っているすべてのメニューに反映されます。")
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
            SearchPicker(items: copySources, prompt: "メニューを検索", name: \.name,
                         detail: { "\($0.section) · \(yen($0.price))" }) { source in
                sheet = nil
                Task { await copy(source) }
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

    private func load(retrying: Bool = false) async {
        guard !retrying || !loading else { return }
        loading = true
        defer { loading = false }
        // Retry only failed reads. Successful sections may contain unsaved edits.
        async let sets: Void = loadPresets(retrying: retrying)
        async let checklist: Void = loadServing(retrying: retrying)
        if let item {
            async let variants: Void = loadVariants(item.id, retrying: retrying)
            if !retrying || choicesError != nil {
                do {
                    let groups: [EditableGroup] = try await catalog.client.get("/v1/menu/items/\(item.id)/selections")
                    draft.setGroups(groups)
                    choicesError = nil
                } catch { choicesError = message(for: error) }
            }
            await variants
        }
        await sets
        await checklist
    }

    private func loadServing(retrying: Bool) async {
        guard !retrying || servingError != nil else { return }
        do {
            let settings: BoardSettings = try await catalog.client.get("/v1/order-board")
            if let lists = settings.servingChecklists {
                serving = item?.servingProductID.flatMap { lists[$0] } ?? ServingChecklist()
                savedServing = serving
            }
            servingError = nil
        } catch { servingError = message(for: error) }
    }

    private func loadVariants(_ id: String, retrying: Bool) async {
        guard !retrying || variantsError != nil else { return }
        do {
            let variants: [EditableVariant] = try await catalog.client.get("/v1/menu/items/\(id)/variants")
            draft.setVariants(variants)
            variantsError = nil
        } catch { variantsError = message(for: error) }
    }

    private func loadPresets(retrying: Bool) async {
        guard !retrying || presetsError != nil else { return }
        do {
            let sets: Presets = try await catalog.client.get("/v1/menu/option-presets")
            presets = sets.items
            presetsError = nil
        } catch { presetsError = message(for: error) }
    }

    private func copy(_ source: MenuItem) async {
        busy = true
        defer { busy = false }
        do {
            let (variants, groups) = try await fetchChoices(source.id)
            let before = (draft.variants.count, draft.groups.count)
            draft.copy(from: source, variants: variants, groups: groups)
            let added = (draft.variants.count - before.0, draft.groups.count - before.1)
            if added == (0, 0) {
                copyNote = "「\(source.name)」から追加できる種類や選択肢はありません。同じ名前の項目は重複して写しません。"
            } else {
                copyNote = "「\(source.name)」から種類 \(added.0) 件、選択肢 \(added.1) 組を写しました。保存すると反映されます。"
            }
            error = nil
        } catch { self.error = message(for: error) }
    }

    private func save() async {
        guard !busy, !loading else { return }
        focused = nil
        busy = true
        defer { busy = false }
        let updatesServing = servingChanged && canSetServing
        do {
            if updatesServing, serving != ServingChecklist() {
                do { _ = try serving.validated() } catch { page = .basic; throw error }
            }
            if savedItem == nil {
                let path = "/v1/menu/items" + (item.map { "/\($0.id)" } ?? "")
                let saved: MenuItem = try await catalog.client.send(item == nil ? "POST" : "PATCH", path, draft.change())
                catalog.replace(saved)
                if updatesServing { savedItem = saved }
            }
        } catch {
            self.error = message(for: error)
            return
        }
        // Do not send the menu again when only this part fails: a new menu would be added twice.
        if let savedItem, updatesServing {
            do {
                guard let id = savedItem.servingProductID else {
                    throw CafeError.input("メニューを開き直して登録してください。")
                }
                try await board.saveServing(serving, for: id)
            } catch {
                self.error = "メニューは保存しましたが、いつも付く品を保存できませんでした。\(message(for: error))"
                await catalog.reload()
                return
            }
        }
        dismiss()
        await catalog.reload()
        if updatesServing { await board.reload() }
    }
}
