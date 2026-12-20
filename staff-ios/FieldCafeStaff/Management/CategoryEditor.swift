import SwiftUI

struct CategoryEditor: View {
    private struct Row: Identifiable {
        let id = UUID()
        var name: String
        var source: Category?
    }
    var onSaved: ([String: String], String?) -> Void = { _, _ in }
    @EnvironmentObject private var catalog: Catalog
    @Environment(\.dismiss) private var dismiss
    @State private var rows: [Row] = []
    @State private var ready = false
    @State private var saving = false
    @State private var error: String?

    var body: some View {
        StaffNavigation {
            List {
                if let error { Notice(error, retry: ready ? nil : { Task { await load() } }) }
                if ready {
                    Section {
                        ForEach($rows) { $row in
                            HStack {
                                TextField("カテゴリ名", text: $row.name)
                                if row.source == nil {
                                    let id = row.id
                                    RemoveButton(label: "新しいカテゴリを削除") { rows.removeAll { $0.id == id } }
                                }
                            }
                        }
                        .onMove { rows.move(fromOffsets: $0, toOffset: $1) }
                        Button { rows.append(Row(name: "")) } label: { Label("カテゴリを追加", systemImage: "plus") }
                    } footer: { Text("右のハンドルで表示順を変えられます。名前を変更すると、所属するメニューにも反映されます。") }
                } else if error == nil { ProgressView() }
            }
            .environment(\.editMode, .constant(.active))
            .disabled(saving)
            .navigationTitle("カテゴリを整理").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { CancelButton().disabled(saving) }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") { Task { await save() } }.keyboardShortcut(.return, modifiers: .command)
                        .disabled(!ready || saving)
                }
            }.interactiveDismissDisabled(saving)
            .task { await load() }
        }
    }

    private func load() async {
        do {
            let list: Categories = try await catalog.client.get("/v1/menu/categories")
            rows = list.categories.map { Row(name: $0.name, source: $0) }
            error = nil
            ready = true
        } catch { self.error = message(for: error) }
    }

    private func save() async {
        struct Entry: Encodable { let slug: String?; let name: String }
        guard !saving else { return }
        let entries = rows.map { Entry(slug: $0.source?.slug, name: $0.name.trimmed) }
        guard entries.allSatisfy({ (1...100).contains($0.name.count) }), Set(entries.map(\.name)).count == entries.count else {
            error = "カテゴリ名は重複しない 1〜100 文字で入力してください。"
            return
        }
        saving = true
        defer { saving = false }
        do {
            let results: Categories = try await catalog.client.send("PUT", "/v1/menu/categories", ["categories": entries])
            catalog.updateCategories(results.categories)
            let added = rows.filter { $0.source == nil }
            var renamed: [String: String] = [:]
            for row in rows {
                if let source = row.source { renamed[source.name] = row.name.trimmed }
            }
            onSaved(renamed, added.count == 1 ? added[0].name.trimmed : nil)
            dismiss()
            await catalog.reload()
        } catch { self.error = message(for: error) }
    }
}
