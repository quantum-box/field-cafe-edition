import SwiftUI

struct MenuList: View {
    enum Sheet: String, Identifiable { case add, categories, presets, photo, discounts; var id: String { rawValue } }
    @EnvironmentObject private var catalog: Catalog
    @State private var query = ""
    @State private var sheet: Sheet?

    var body: some View {
        let items = catalog.items.filter { query.isEmpty || MenuSearch($0.name + " " + $0.section + " " + yen($0.price) + " " + String($0.price)).matches(query) }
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
                                if let id = item.storefrontProductId, catalog.updatingAvailability(id) {
                                    Image(systemName: "arrow.triangle.2.circlepath").accessibilityLabel("同期中")
                                }
                                if let id = item.storefrontProductId, catalog.availabilityErrors[id] != nil {
                                    Label("保存失敗", systemImage: "exclamationmark.triangle").font(.caption).foregroundStyle(.red)
                                } else if let id = item.storefrontProductId, catalog.soldOut(id) == true {
                                    Text("売り切れ").font(.caption).foregroundStyle(.secondary).fixedSize()
                                } else if !item.published {
                                    Text("非公開").font(.caption).foregroundStyle(.secondary).fixedSize()
                                }
                            }.padding(.vertical, 4)
                        }
                    }
                }
            }
        }
        .listStyle(.plain)
        .searchable(text: $query, prompt: "メニュー名・カテゴリ・価格で検索")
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

private struct MenuDetail: View {
    let item: MenuItem
    @EnvironmentObject private var catalog: Catalog
    @EnvironmentObject private var board: LiveBoard
    @Environment(\.dismiss) private var dismiss
    @State private var confirm = false
    @State private var edit = false
    @State private var busy = false
    @State private var error: String?

    private var current: MenuItem { catalog.items.first { $0.id == item.id } ?? item }
    private var updating: Bool { current.storefrontProductId.map(catalog.updatingAvailability) ?? false }

    var body: some View {
        List {
            if let error { Notice(error) }
            MenuPhotoSection(current: current, busy: $busy, error: $error)
            Section {
                ValueRow("名前", current.name)
                ValueRow("価格", yen(current.price))
                ValueRow("カテゴリ", current.section)
                if let id = current.servingProductID,
                   let names = board.settings.servingChecklists?[id]?.includedItems, !names.isEmpty {
                    ValueRow("いつも付く品", names.joined(separator: "・"))
                }
                if let description = current.description?.nonBlank { Text(description) }
            }
            Section("販売状況") {
                ValueRow("メニューに公開", current.published ? "はい" : "いいえ")
                let available = current.orderable && current.storefrontProductId.flatMap(catalog.soldOut) != true
                ValueRow("注文可能", available ? "はい" : "いいえ")
                let period = SaleWindow(current)
                if let start = period.start { ValueRow("販売開始", Japan.day(start)) }
                if let end = period.lastDay { ValueRow("販売終了", Japan.day(end)) }
                if let id = current.storefrontProductId?.nonBlank {
                    AvailabilityToggle(id: id)
                }
            }
            Section { Button("メニューを削除", role: .destructive) { confirm = true }.disabled(updating) }
        }
        .disabled(busy)
        .overlay { if busy { ProgressView() } }
        .navigationTitle("メニュー詳細")
        .toolbar {
            ToolbarItem(placement: .navigationBarTrailing) { Button("編集") { edit = true }.disabled(busy || updating) }
        }
        .task(id: current.storefrontProductId) {
            if let id = current.storefrontProductId?.nonBlank { await catalog.loadAvailability(id) }
        }
        .sheet(isPresented: $edit) { MenuEditor(item: current) }
        .confirmationDialog("「\(current.name)」を削除しますか？", isPresented: $confirm, titleVisibility: .visible) {
            Button("削除", role: .destructive) { Task { await remove() } }
            Button("キャンセル", role: .cancel) {}
        }
    }

    private func remove() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do { try await catalog.remove(current); dismiss() }
        catch { self.error = message(for: error) }
    }
}

struct AvailabilityToggle: View {
    let id: String
    @EnvironmentObject private var catalog: Catalog

    var body: some View {
        if catalog.soldOut(id) != nil {
            Toggle(isOn: Binding(get: { catalog.soldOut(id) ?? false }, set: { value in
                catalog.setSoldOut(value, for: id)
            })) {
                HStack {
                    Text("売り切れ")
                    if catalog.updatingAvailability(id) { Text("同期中").font(.caption).foregroundStyle(.secondary) }
                }
            }
        } else {
            Button("売り切れ状態を確認") { Task { await catalog.loadAvailability(id) } }
        }
        if let notice = catalog.availabilityErrors[id] { Notice(notice) }
    }
}

struct MenuPhotoSection: View {
    let current: MenuItem
    @Binding var busy: Bool
    @Binding var error: String?
    @EnvironmentObject private var catalog: Catalog

    var body: some View {
        Section {
            if let url = current.imageUrls?.first.flatMap(URL.init(string:)), url.scheme == "https" {
                AsyncImage(url: url) { image in image.resizable().scaledToFit() }
                    placeholder: { ProgressView() }
                    .frame(maxWidth: .infinity).frame(maxHeight: 300)
            }
            PhotoMenu(title: current.imageUrls?.isEmpty == false ? "写真を変更" : "写真を追加", use: .product) { result in
                Task { await upload(result) }
            }
        } footer: {
            Text("写真は選ぶとすぐに反映されます。")
        }
    }

    private func upload(_ result: Result<MenuPhoto, Error>) async {
        struct Upload: Encodable { let contentType: String; let size: Int }
        struct Pending: Decodable { let uploadUrl: URL; let storageKey: String }
        guard !busy else { return }
        busy = true
        error = nil
        defer { busy = false }
        do {
            let photo = try result.get()
            let path = "/v1/menu/items/\(current.id)/images"
            let body = Upload(contentType: photo.contentType, size: photo.data.count)
            let pending: Pending = try await catalog.client.send("POST", path + "/upload-url", body)
            try await catalog.client.session.http.upload(photo.data, to: pending.uploadUrl, as: body.contentType)
            let saved: MenuItem = try await catalog.client.send("POST", path + "/confirm", ["storageKey": pending.storageKey])
            catalog.replace(saved)
            await catalog.reload()
        } catch { self.error = message(for: error) }
    }
}
