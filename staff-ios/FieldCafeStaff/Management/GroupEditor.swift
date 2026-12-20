import SwiftUI

struct RemoveButton: View {
    let label: String
    let action: () -> Void

    var body: some View {
        Button(role: .destructive, action: action) {
            Image(systemName: "minus.circle").frame(width: 40, height: 44)
        }.buttonStyle(.borderless).accessibilityLabel(label)
    }
}

struct GroupEditor: View {
    @Binding var groups: [GroupDraft]
    private var custom: [UUID] { groups.filter { $0.presetId == nil }.map(\.id) }
    var body: some View {
        ForEach($groups) { $group in
            let groupID = group.id
            if group.presetId == nil {
                Section {
                    TextField("まとまりの名前（例　温度）", text: $group.name)
                    Toggle("必須", isOn: $group.required)
                    Toggle("複数選択", isOn: $group.multiple)
                    ForEach($group.options) { $option in
                        let optionID = option.id
                        HStack(spacing: 6) {
                            TextField("選択肢", text: $option.name)
                            Button {
                                let text = option.delta.trimmed
                                if text.hasPrefix("-") || text.hasPrefix("−") || text.hasPrefix("－") {
                                    option.delta = String(text.dropFirst())
                                } else { option.delta = "-" + text }
                            } label: { Image(systemName: "plusminus").frame(width: 34, height: 44) }
                                .buttonStyle(.borderless).accessibilityLabel("加算と値引きを切り替え")
                            TextField("差額", text: $option.delta).keyboardType(.numbersAndPunctuation)
                                .frame(maxWidth: 80).multilineTextAlignment(.trailing)
                            Text("円").foregroundStyle(.secondary)
                            RemoveButton(label: "選択肢を削除") { group.options.removeAll { $0.id == optionID } }
                        }
                    }
                    .onMove { group.options.move(fromOffsets: $0, toOffset: $1) }
                    Button { group.options.append(OptionDraft()) } label: { Label("選択肢を追加", systemImage: "plus") }
                    HStack {
                        Button { move(group.id, by: -1) } label: { Image(systemName: "arrow.up").frame(width: 44, height: 44) }
                            .accessibilityLabel("まとまりを上へ").disabled(custom.first == group.id)
                        Button { move(group.id, by: 1) } label: { Image(systemName: "arrow.down").frame(width: 44, height: 44) }
                            .accessibilityLabel("まとまりを下へ").disabled(custom.last == group.id)
                        Spacer()
                        Button("まとまりを削除", role: .destructive) { groups.removeAll { $0.id == groupID } }
                    }.buttonStyle(.borderless)
                } header: { Text(group.name.nonBlank ?? "新しい選択肢") }
            }
        }
        Section {
            Button { groups.append(.temperature) } label: { Label("HOT・ICE を追加", systemImage: "thermometer") }
            Button { groups.append(GroupDraft()) } label: { Label("まとまりを追加", systemImage: "plus") }
        } footer: {
            Text("差額は基本の価格に加算します。値引きする選択肢にはマイナスを付けてください。")
        }
    }

    private func move(_ id: UUID, by offset: Int) {
        guard let current = custom.firstIndex(of: id), custom.indices.contains(current + offset),
              let from = groups.firstIndex(where: { $0.id == id }),
              let to = groups.firstIndex(where: { $0.id == custom[current + offset] }) else { return }
        groups.swapAt(from, to)
    }
}

struct PresetList: View {
    struct Editing: Identifiable {
        var id = UUID()
        let preset: OptionPreset?
    }
    var onUpdate: ([OptionPreset]) -> Void = { _ in }
    @EnvironmentObject private var catalog: Catalog
    @State private var list: [OptionPreset] = []
    @State private var editing: Editing?
    @State private var loading = true
    @State private var error: String?

    var body: some View {
        StaffNavigation {
            List {
                if let error { Notice(error) { Task { await load() } } }
                else if loading { ProgressView() }
                else if list.isEmpty { EmptyState(icon: "checklist", title: "選択肢セットがありません") }
                ForEach(list) { item in
                    Button { editing = Editing(preset: item) } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(item.name).font(.headline)
                            Text(item.summary).font(.subheadline).lineLimit(3).foregroundStyle(.secondary)
                            Text("使用中のメニュー \(item.productCount ?? 0) 品").font(.caption).foregroundStyle(.secondary)
                        }.frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
                    }.buttonStyle(.plain)
                }
            }
            .navigationTitle("選択肢セット").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { CloseButton() }
                ToolbarItem(placement: .primaryAction) {
                    Button { editing = Editing(preset: nil) } label: { Image(systemName: "plus") }
                        .accessibilityLabel("選択肢セットを追加").disabled(loading || error != nil)
                }
            }
            .task { await load() }.refreshable { await load() }
            .sheet(item: $editing) { target in
                PresetEditor(preset: target.preset) {
                    Task { await load(); await catalog.reload() }
                }
            }
        }
    }

    private func load() async {
        loading = true
        defer { loading = false }
        do {
            let sets: Presets = try await catalog.client.get("/v1/menu/option-presets")
            list = sets.items
            onUpdate(list)
            error = nil
        } catch { self.error = message(for: error) }
    }
}

private struct PresetEditor: View {
    let preset: OptionPreset?
    let onSaved: () -> Void
    @EnvironmentObject private var catalog: Catalog
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var groups: [GroupDraft] = []
    @State private var error: String?
    @State private var saving = false
    @State private var deleting = false

    init(preset: OptionPreset?, onSaved: @escaping () -> Void) {
        self.preset = preset
        self.onSaved = onSaved
        _name = State(initialValue: preset?.name ?? "")
        _groups = State(initialValue: preset?.optionGroups.map { GroupDraft($0) } ?? [])
    }

    var body: some View {
        StaffNavigation {
            Form {
                if let error { Notice(error) }
                Section {
                    TextField("セットの名前", text: $name)
                } footer: {
                    if let count = preset?.productCount, count > 0 {
                        Text("保存すると、このセットを使っている \(count) 品の選択肢が変わります。")
                    }
                }
                GroupEditor(groups: $groups)
                if preset != nil {
                    Button("セットを削除", role: .destructive) { deleting = true }
                        .confirmationDialog("セットを削除しますか？ 各メニューには選択肢が残ります。",
                                            isPresented: $deleting, titleVisibility: .visible) {
                            Button("削除", role: .destructive) { Task { await save(delete: true) } }
                            Button("キャンセル", role: .cancel) {}
                        }
                }
            }
            .disabled(saving)
            .interactiveDismissDisabled(saving)
            .navigationTitle("選択肢セット").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { CancelButton().disabled(saving) }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") { Task { await save(delete: false) } }.keyboardShortcut(.return, modifiers: .command)
                        .disabled(name.trimmed.isEmpty || groups.isEmpty || saving)
                }
            }
        }
    }

    private func save(delete: Bool) async {
        struct Input: Encodable { let name: String; let optionGroups: [GroupDraft.Input] }
        guard !saving else { return }
        saving = true
        defer { saving = false }
        let path = "/v1/menu/option-presets" + (preset.map { "/\($0.id)" } ?? "")
        do {
            if delete { try await catalog.client.delete(path) }
            else {
                let body = Input(name: name.trimmed, optionGroups: try groups.map { try $0.input() })
                let _: Empty = try await catalog.client.send(preset == nil ? "POST" : "PATCH", path, body)
            }
            onSaved()
            dismiss()
        } catch { self.error = message(for: error) }
    }
}
