import SwiftUI

struct MenuImport: View {
    private struct Candidate: Decodable {
        let name: String
        let price: Int?
        let category: String?
        let description: String?
    }

    private struct ResultList: Decodable { let candidates: [Candidate] }

    private struct Row: Identifiable {
        let id = UUID()
        var selected = true
        var draft = MenuDraft()
        var saved = false
        var error: String?

        init(_ candidate: Candidate) {
            draft.name = candidate.name
            draft.price = candidate.price.map(String.init) ?? ""
            draft.category = candidate.category ?? ""
            draft.description = candidate.description ?? ""
        }
    }

    @EnvironmentObject private var catalog: Catalog
    @Environment(\.dismiss) private var dismiss
    @State private var rows: [Row] = []
    @State private var error: String?
    @State private var processing = false
    @State private var saving = false
    @State private var registered = 0

    private var count: Int { rows.filter { $0.selected && !$0.saved }.count }

    var body: some View {
        StaffNavigation {
            Form {
                Section {
                    PhotoMenu(title: "メニュー表の写真を選ぶ", use: .extraction) { result in
                        Task { await extract(result) }
                    }
                    if processing { ProgressView("写真を読み取り中…") }
                } footer: { Text("読み取った候補を確認し、選択した商品だけを非公開で登録します。") }
                if registered > 0 {
                    Label("\(registered) 品を非公開で登録しました。内容を確認してから公開してください。", systemImage: "checkmark.circle")
                }
                if let error { Notice(error) }
                ForEach($rows) { $row in
                    Section {
                        if row.saved { Label(row.draft.name + "　登録済み", systemImage: "checkmark.circle") }
                        else {
                            Toggle("登録する", isOn: $row.selected)
                            TextField("メニュー名", text: $row.draft.name)
                            HStack {
                                TextField("価格", text: $row.draft.price).keyboardType(.staffDigits)
                                Text("円")
                            }
                            TextField("カテゴリ", text: $row.draft.category)
                            TextField("説明", text: $row.draft.description)
                            if let error = row.error { Notice(error) }
                        }
                    }
                }
            }
            .disabled(processing || saving)
            .safeAreaInset(edge: .bottom) {
                if rows.contains(where: { !$0.saved }) {
                    PrimaryButton("\(count) 品を非公開で登録", working: saving) { Task { await save() } }
                        .disabled(processing || count == 0)
                        .keyboardShortcut(.return, modifiers: .command).padding().background(.regularMaterial)
                }
            }
            .navigationTitle("写真から取り込む").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { CloseButton().disabled(saving) } }
            .interactiveDismissDisabled(saving)
        }
    }

    private func extract(_ result: Result<MenuPhoto, Error>) async {
        processing = true
        error = nil
        defer { processing = false }
        do {
            var request = try URLRequest(Service.cafe, "/v1/menu/extract", method: "POST")
            request.timeoutInterval = 120
            let photo = try result.get()
            request.httpBody = photo.data
            request.setValue(photo.contentType, forHTTPHeaderField: "Content-Type")
            let response: ResultList = try await decode(catalog.client.data(request))
            registered = 0
            rows = response.candidates.map(Row.init)
            if rows.isEmpty { error = "商品が見つかりませんでした。別の写真をお試しください。" }
        } catch { self.error = message(for: error) }
    }

    private func save() async {
        guard !saving, count > 0 else { return }
        saving = true
        defer { saving = false }
        error = nil
        // Validate the entire selection before creating the first item.
        var pending: [(Int, MenuChange)] = []
        for index in rows.indices where rows[index].selected && !rows[index].saved {
            do {
                pending.append((index, try rows[index].draft.change()))
                rows[index].error = nil
            } catch {
                rows[index].error = message(for: error)
                self.error = "\(index + 1) 行目を確認してください。今回はまだ登録していません。"
                return
            }
        }
        var failed = 0
        for (index, input) in pending {
            do {
                let item: MenuItem = try await catalog.client.send("POST", "/v1/menu/items", input)
                rows[index].saved = true
                registered += 1
                catalog.replace(item)
            } catch is CancellationError { return }
            catch {
                failed += 1
                rows[index].error = message(for: error)
                if CafeError.uncertain(error) {
                    rows[index].selected = false
                    rows[index].error = "結果が分かりません。再登録の前に一覧を確認してください。"
                }
            }
        }
        if failed > 0 { error = "\(failed) 品の登録を確認できませんでした。各商品の説明を確認してください。" }
        await catalog.reload()
    }
}
