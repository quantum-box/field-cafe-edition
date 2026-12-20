import SwiftUI

struct MenuList: View {
    enum Sheet: String, Identifiable { case add, categories, presets, photo, discounts; var id: String { rawValue } }
    @EnvironmentObject private var catalog: Catalog
    @State private var query = ""
    @State private var sheet: Sheet?

    var body: some View {
        let items = catalog.items.filter { query.isEmpty || MenuSearch($0.name + $0.section).matches(query) }
        List {
            if let error = catalog.adminError { Notice(error) { Task { await catalog.reload() } } }
            if catalog.loading && items.isEmpty { ProgressView().frame(maxWidth: .infinity) }
            else if items.isEmpty && catalog.adminError == nil {
                EmptyState(icon: "menucard", title: "該当するメニューがありません").listRowSeparator(.hidden)
            }
            ForEach(groupedMenu(items, order: catalog.categories.map(\.name), key: \.section)) { section in
                Section(section.id) {
                    ForEach(section.items) { item in
                        NavigationLink {
                            MenuDetail(item: item)
                        } label: {
                            HStack(spacing: 12) {
                                Thumbnail(url: item.imageUrls?.first.flatMap(URL.init(string:)))
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(item.name).font(.body.weight(.medium))
                                    Text(yen(item.price)).foregroundStyle(.secondary).font(.subheadline)
                                }
                                Spacer()
                                if !item.published {
                                    Text("非公開").font(.caption).foregroundStyle(.secondary).fixedSize()
                                }
                            }.padding(.vertical, 4)
                        }
                    }
                }
            }
        }
        .listStyle(.plain)
        .searchable(text: $query, prompt: "メニュー名・カテゴリで検索")
        .refreshable { await catalog.reload() }
        .toolbar {
            ToolbarItemGroup(placement: .navigationBarTrailing) {
                Menu {
                    Button { sheet = .discounts } label: { Label("割引管理", systemImage: "tag") }
                    Button { sheet = .photo } label: { Label("写真から取り込む", systemImage: "doc.viewfinder") }
                    Button { sheet = .categories } label: { Label("カテゴリを整理", systemImage: "list.bullet") }
                    Button { sheet = .presets } label: { Label("選択肢セット", systemImage: "checklist") }
                } label: { Image(systemName: "ellipsis.circle") }.accessibilityLabel("メニュー管理")
                Button { sheet = .add } label: { Image(systemName: "plus") }.accessibilityLabel("メニューを追加")
            }
        }
        .sheet(item: $sheet) { target in
            switch target {
            case .add: MenuEditor(item: nil)
            case .categories: CategoryEditor()
            case .presets: PresetList()
            case .photo: MenuImport()
            case .discounts: DiscountManager()
            }
        }
    }
}

private struct Availability: Codable { let soldOut: Bool }

private struct MenuDetail: View {
    let item: MenuItem
    @EnvironmentObject private var catalog: Catalog
    @Environment(\.dismiss) private var dismiss
    @State private var confirm = false
    @State private var edit = false
    @State private var busy = false
    @State private var error: String?
    @State private var soldOut: Bool?
    @State private var photo: PhotoSource?

    private var current: MenuItem { catalog.items.first { $0.id == item.id } ?? item }

    var body: some View {
        List {
            if let error { Notice(error) }
            Section {
                if let url = current.imageUrls?.first.flatMap(URL.init(string:)), url.scheme == "https" {
                    AsyncImage(url: url) { image in image.resizable().scaledToFit() }
                        placeholder: { ProgressView() }
                        .frame(maxWidth: .infinity).frame(maxHeight: 300)
                }
                PhotoMenu(title: current.imageUrls?.isEmpty == false ? "写真を変更" : "写真を追加", source: $photo)
            }
            Section {
                ValueRow("名前", current.name)
                ValueRow("価格", yen(current.price))
                ValueRow("カテゴリ", current.section)
                if let description = current.description?.nonBlank { Text(description) }
            }
            Section("販売状況") {
                ValueRow("メニューに公開", current.published ? "はい" : "いいえ")
                ValueRow("注文可能", current.orderable ? "はい" : "いいえ")
                let period = SaleWindow(current)
                if let start = period.start { ValueRow("販売開始", Japan.day(start)) }
                if let end = period.lastDay { ValueRow("販売終了", Japan.day(end)) }
                if let id = current.storefrontProductId?.nonBlank {
                    if let soldOut {
                        Toggle("売り切れ", isOn: Binding(get: { soldOut }, set: { value in
                            Task { await saveAvailability(id, value) }
                        }))
                    } else {
                        Button("売り切れ状態を確認") { Task { await loadAvailability() } }
                    }
                }
            }
            Section { Button("メニューを削除", role: .destructive) { confirm = true } }
        }
        .disabled(busy)
        .overlay { if busy { ProgressView() } }
        .navigationTitle("メニュー詳細")
        .toolbar {
            ToolbarItem(placement: .navigationBarTrailing) { Button("編集") { edit = true }.disabled(busy) }
        }
        .task(id: current.storefrontProductId) { await loadAvailability() }
        .sheet(isPresented: $edit) { MenuEditor(item: current) }
        .sheet(item: $photo) { source in
            PhotoPicker(source: source) { result in Task { await upload(result) } }
        }
        .confirmationDialog("「\(current.name)」を削除しますか？", isPresented: $confirm, titleVisibility: .visible) {
            Button("削除", role: .destructive) { Task { await remove() } }
            Button("キャンセル", role: .cancel) {}
        }
    }

    private func loadAvailability() async {
        guard let id = current.storefrontProductId?.nonBlank else { return }
        let state: Availability? = try? await catalog.client.get("/v1/menu/products/\(id)/availability")
        soldOut = state?.soldOut
    }

    private func saveAvailability(_ id: String, _ value: Bool) async {
        guard !busy else { return }
        busy = true
        error = nil
        defer { busy = false }
        do {
            let state: Availability = try await catalog.client.send("PUT", "/v1/menu/products/\(id)/availability", Availability(soldOut: value))
            soldOut = state.soldOut
            await catalog.reload()
        } catch { self.error = message(for: error) }
    }

    private func remove() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do { try await catalog.remove(current); dismiss() }
        catch { self.error = message(for: error) }
    }

    private func upload(_ result: Result<Data, Error>) async {
        struct Upload: Encodable { let contentType: String; let size: Int }
        struct Pending: Decodable { let uploadUrl: URL; let storageKey: String }
        guard !busy else { return }
        busy = true
        error = nil
        defer { busy = false }
        do {
            let bytes = try result.get()
            let path = "/v1/menu/items/\(current.id)/images"
            let body = Upload(contentType: "image/jpeg", size: bytes.count)
            let pending: Pending = try await catalog.client.send("POST", path + "/upload-url", body)
            try await catalog.client.session.http.upload(bytes, to: pending.uploadUrl, as: body.contentType)
            let saved: MenuItem = try await catalog.client.send("POST", path + "/confirm", ["storageKey": pending.storageKey])
            catalog.replace(saved)
            await catalog.reload()
        } catch { self.error = message(for: error) }
    }
}
