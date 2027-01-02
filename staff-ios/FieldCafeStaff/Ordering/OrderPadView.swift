import SwiftUI

struct OrderPadView: View {
    @EnvironmentObject private var pad: OrderPad
    @EnvironmentObject private var board: LiveBoard
    @EnvironmentObject private var catalog: Catalog
    @FocusState private var searchFocused: Bool
    @Binding var checking: Bool
    @Binding var fetching: Bool
    @State private var recommended: [String] = []
    @State private var lastRequest: RecommendationKey?
    @Environment(\.scenePhase) private var scenePhase

    private var suggestionKey: RecommendationKey? {
        guard !pad.draft.awaitingConfirmation, catalog.products.contains(where: \.orderable) else { return nil }
        return RecommendationKey(pad.draft)
    }

    var body: some View {
        VStack(spacing: 0) {
            StorePicker()
            if pad.sending {
                Label("注文を送信中", systemImage: "paperplane")
                    .font(.subheadline).foregroundStyle(.secondary).padding(.bottom, 8)
            } else if pad.draft.awaitingConfirmation {
                Notice("送信結果が分かりません。「送信状況を確認」から注文を確認してください。")
            } else if let error = pad.error {
                Notice(error)
            } else if let receipt = pad.receipt {
                Label(receipt, systemImage: "checkmark.circle.fill")
                    .foregroundStyle(.green).font(.subheadline).padding(.bottom, 8)
            }
            if let notice = pad.discountNotice {
                Button { pad.discountNotice = nil } label: {
                    Label(notice, systemImage: "xmark.circle").font(.subheadline)
                }.padding(.horizontal)
            }
            ProductPicker(draft: $pad.draft, loading: $fetching, searchFocused: $searchFocused,
                          checking: checking, recommendations: recommended, showsDiscounts: true) {
                pad.receipt = nil
                pad.error = nil
            }
            .id(pad.draft.date)
            .disabled(pad.sending || pad.draft.awaitingConfirmation)
            if #unavailable(iOS 26.1), !pad.draft.lines.isEmpty {
                CartBar(checking: $checking, fetching: fetching)
                    .padding(.horizontal, 18).padding(.vertical, 10)
                    .background(.regularMaterial)
            }
        }
        .onChange(of: checking) { if $0 { searchFocused = false } }
        .sheet(isPresented: $checking) { CheckoutView() }
        .onAppear { checkDay() }
        .onChange(of: scenePhase) { if $0 == .active { checkDay() } }
        .task(id: suggestionKey) {
            guard let key = suggestionKey else {
                recommended = []
                lastRequest = nil
                return
            }
            guard key != lastRequest else { return }
            recommended = []
            lastRequest = nil
            do {
                try await Task.sleep(nanoseconds: 800_000_000)
                guard suggestionKey == key else { return }
                let request = RecommendationRequest(products: catalog.products, draft: pad.draft)
                let result: Recommendations = try await catalog.client.send("POST", "/v1/menu/recommendations", request)
                guard !Task.isCancelled, suggestionKey == key else { return }
                recommended = result.items.map(\.id)
                lastRequest = key
            } catch { /* Suggestions are optional. */ }
        }
    }

    private func checkDay() {
        if pad.startNewDayIfNeeded() {
            checking = false
            searchFocused = false
            lastRequest = nil
        }
    }
}

struct CartBar: View {
    @EnvironmentObject private var pad: OrderPad
    @Binding var checking: Bool
    let fetching: Bool

    var body: some View {
        HStack(spacing: 8) {
            VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: 6) {
                    Text("\(pad.draft.quantity)点").fixedSize()
                    Text(yen(pad.payable)).bold().monospacedDigit()
                }.font(.headline).lineLimit(1).minimumScaleFactor(0.75)
                if let quote = pad.applied {
                    HStack(spacing: 4) {
                        Text(quote.rule.name).lineLimit(1)
                        Text(yen(-quote.amount)).fixedSize()
                    }.font(.caption).foregroundStyle(.secondary)
                }
            }
            Spacer(minLength: 0)
            Button {
                pad.error = nil
                checking = true
            } label: {
                Label(pad.sending ? "送信中" : pad.draft.awaitingConfirmation ? "送信状況を確認" : "注文を確認", systemImage: "cart")
                    .font(.headline).frame(minHeight: 34)
            }
            .buttonStyle(.borderedProminent).disabled(fetching || pad.sending)
            .layoutPriority(1)
        }
    }
}

struct ProductPicker: View {
    private struct Picking: Identifiable {
        let product: Product
        let choices: Selections
        var id: String { product.id }
    }

    @EnvironmentObject private var catalog: Catalog
    @EnvironmentObject private var pad: OrderPad
    @EnvironmentObject private var board: LiveBoard
    private let discountFilter = "\0discount"
    @Binding var draft: OrderDraft
    @Binding var loading: Bool
    @FocusState.Binding var searchFocused: Bool
    var checking = false
    @StateObject private var listener = MenuListener()
    @Environment(\.scenePhase) private var scene
    @State private var consent = false
    var recommendations: [String] = []
    var onlyOrderable = false
    var showsDiscounts = false
    var onAdd: () -> Void

    @State private var search = ""
    @State private var category: String?
    @State private var loadingID: String?
    @State private var choosing: Picking?
    @State private var error: String?

    private var items: [Product] { catalog.products.filter { !onlyOrderable || $0.orderable } }

    private var suggested: [Product] {
        guard !listener.active, search.isEmpty, category == nil else { return [] }
        return recommendations.compactMap { id in
            guard !draft.lines.contains(where: { $0.productId == id }) else { return nil }
            return items.first { $0.id == id && $0.orderable }
        }
    }

    var body: some View {
        let all = groupedMenu(items, key: \.category)
        let filtered = items.filter { ($0.category == category || category == nil) && $0.search.matches(search) }
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                SearchField(query: $search, placeholder: "商品名・カテゴリで検索", focused: $searchFocused)
                if showsDiscounts && LiveMenu.enabled(for: catalog.client.tenant.id) {
                    Button {
                        if listener.active { listener.stop() }
                        else { searchFocused = false; consent = true }
                    } label: {
                        Image(systemName: listener.active ? "stop.circle.fill" : "mic.circle.fill")
                            .font(.largeTitle).foregroundStyle(listener.active ? Color.red : Color.accentColor)
                            .frame(width: 44, height: 44)
                    }
                    .accessibilityLabel(listener.active ? "聞き取りを停止" : "音声で候補を表示")
                    .disabled(!listener.active && !items.contains(where: \.orderable))
                    .alert("注文を聞き取りますか？", isPresented: $consent) {
                        Button("開始") { listener.start(catalog) }
                        Button("キャンセル", role: .cancel) {}
                    } message: {
                        Text("お客さまの同意を得てから開始してください。音声と販売中のメニューを OpenAI に送ります。聞き取った言葉を一時表示します。音声は再生せず、最長5分で停止します。")
                    }
                }
            }
            .padding(.horizontal).padding(.vertical, 8)
            .background(listener.transport)
            .onDisappear { listener.stop() }
            .onChange(of: checking) { if $0 { listener.stop() } }
            .onChange(of: board.store?.id) { _ in listener.stop() }
            .onChange(of: scene) { if $0 == .background { listener.stop() } }
            if listener.active {
                VStack(alignment: .leading, spacing: 6) {
                    if listener.phase == .connecting {
                        HStack {
                            ProgressView()
                            Text("マイクと AI に接続中…").font(.subheadline)
                        }
                    } else {
                        HStack(spacing: 8) {
                            HStack(spacing: 2) {
                                ForEach(0..<5) { index in
                                    Capsule()
                                        .fill(index < listener.level ? Color.red : Color.secondary.opacity(0.25))
                                        .frame(width: 3, height: CGFloat(5 + 3 * index))
                                }
                            }
                            .accessibilityElement()
                            .accessibilityLabel("マイク入力")
                            .accessibilityValue("\(listener.level) / 5")
                            Text("聞き取り中").font(.subheadline.bold()).foregroundStyle(.red).fixedSize()
                            Text(listener.feedback).font(.caption).foregroundStyle(.secondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        if !listener.transcript.isEmpty {
                            Text(listener.transcript).font(.subheadline).lineLimit(2).truncationMode(.head)
                                .privacySensitive()
                        }
                    }
                    if !listener.ids.isEmpty {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack {
                                ForEach(listener.ids, id: \.self) { id in
                                    if let product = items.first(where: { $0.id == id && $0.orderable }) {
                                        Button("\(product.name)  \(yen(product.price))") { choose(product) }
                                            .buttonStyle(.bordered).disabled(loading)
                                            .accessibilityIdentifier("live-\(id)")
                                    }
                                }
                            }
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal).padding(.bottom, 8)
            } else if case let .failed(reason) = listener.phase {
                Notice(reason).padding(.horizontal)
            }
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    filter(nil)
                    if showsDiscounts { filter(discountFilter) }
                    ForEach(all) { section in filter(section.id) }
                }.padding(.horizontal)
            }.padding(.bottom, 6)
            Divider()
            if let error { Notice(error).padding(.horizontal).padding(.top, 6) }
            if let notice = catalog.menuError {
                Notice(notice) { Task { await catalog.reload() } }.padding()
            }
            if catalog.loading && items.isEmpty {
                ProgressView("メニューを読み込み中…").frame(maxHeight: .infinity)
            } else {
                List {
                    if !suggested.isEmpty {
                        Section { ForEach(suggested) { row($0) } } header: {
                            Label("AI のおすすめ", systemImage: "sparkles")
                        }
                    }
                    ForEach(groupedMenu(filtered, key: \.category)) { section in
                        Section(section.id) { ForEach(section.items) { row($0) } }
                    }
                    if showsDiscounts && (category == nil || category == discountFilter) {
                        DiscountRows(search: search, showEmpty: category == discountFilter)
                    }
                    if filtered.isEmpty && catalog.menuError == nil && category != discountFilter && !hasDiscountMatches {
                        VStack {
                            EmptyState(icon: items.isEmpty ? "menucard" : "magnifyingglass",
                                       title: items.isEmpty ? "注文できる商品がありません" : "該当する商品がありません")
                            if !items.isEmpty {
                                Button("条件をクリア") {
                                    searchFocused = false
                                    search = ""
                                    category = nil
                                }.buttonStyle(.bordered)
                            }
                        }.listRowSeparator(.hidden)
                    }
                }
                .listStyle(.plain)
                .simultaneousGesture(DragGesture(minimumDistance: 12).onChanged { _ in
                    if searchFocused { searchFocused = false }
                })
                .refreshable {
                    await catalog.reload()
                    if showsDiscounts { try? await pad.loadDiscounts(store: board.store?.id) }
                }
                .id(category)
            }
        }
        .sheet(item: $choosing) { request in
            OptionPicker(product: request.product, selections: request.choices, add: append)
        }
    }

    private var hasDiscountMatches: Bool {
        guard showsDiscounts, category == nil, let catalog = pad.discounts else { return false }
        return !catalog.visibleRules(matching: search).isEmpty
    }

    private func filter(_ value: String?) -> some View {
        Button {
            searchFocused = false
            category = value
        } label: {
            Text(value == discountFilter ? "割引" : value ?? "すべて").font(.subheadline.weight(.medium))
                .padding(.horizontal, 14).frame(minHeight: 36)
                .foregroundStyle(category == value ? Color.white : Color.primary)
                .background(category == value ? Color.accentColor : Color(uiColor: .tertiarySystemFill), in: Capsule())
                .frame(minHeight: 44)
                .contentShape(Rectangle())
        }.buttonStyle(.plain).accessibilityAddTraits(category == value ? .isSelected : [])
    }

    private func row(_ product: Product) -> some View {
        let inCart = draft.lines.filter { $0.productId == product.id }
        let count = inCart.reduce(0) { $0 + $1.quantity }
        return HStack(spacing: 6) {
            Button { choose(product) } label: {
                HStack(spacing: 12) {
                    Thumbnail(url: product.photo)
                    VStack(alignment: .leading, spacing: 5) {
                        Text(product.name).font(.body.weight(.medium)).multilineTextAlignment(.leading)
                        Text(yen(product.price)).font(.subheadline).foregroundStyle(.secondary)
                    }
                    Spacer(minLength: 2)
                    if loadingID == product.id { ProgressView() }
                    else if !product.orderable { Text("在庫切れ").font(.caption).foregroundStyle(.secondary) }
                    else if count == 0 {
                        Image(systemName: "plus.circle").font(.title2).foregroundStyle(.tint).accessibilityHidden(true)
                    }
                }
                .frame(minHeight: 48)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain).disabled(!product.orderable || loading)
            .accessibilityLabel("\(product.name)、\(yen(product.price))")
            .accessibilityHint(product.orderable ? "注文に追加" : "在庫切れ")
            if let last = inCart.last {
                Button { draft.change(last.id, by: -1) } label: {
                    Image(systemName: "minus.circle").font(.title2).frame(width: 44, height: 44)
                }.buttonStyle(.borderless).accessibilityLabel("\(product.name)を減らす")
                Text("\(count)").monospacedDigit().font(.headline).foregroundStyle(.tint)
                    .frame(minWidth: 24)
            }
        }
        .contentShape(Rectangle())
    }

    private func append(_ line: CartLine) {
        draft.add(line)
        onAdd()
    }

    private func choose(_ product: Product) {
        guard !loading, product.orderable else { return }
        // A focused search field can restore its keyboard over the tabs after the sheet closes.
        searchFocused = false
        error = nil
        if let choices = catalog.cachedChoices(for: product.id) {
            select(product, choices: choices)
            return
        }
        let day = draft.date
        loadingID = product.id
        loading = true
        Task {
            defer { loadingID = nil; loading = false }
            do {
                let choices = try await catalog.choices(for: product.id)
                guard day == draft.date else { return }
                select(product, choices: choices)
            } catch { self.error = message(for: error) }
        }
    }

    private func select(_ product: Product, choices: Selections) {
        guard catalog.products.contains(where: { $0.id == product.id && $0.orderable && $0.price == product.price })
        else {
            error = "商品の価格または販売状況が変わりました。メニューを確認してください。"
            return
        }
        if choices == .plain, let line = choices.line(for: product, selected: [:]) { append(line) }
        else { choosing = Picking(product: product, choices: choices) }
    }
}

private struct OptionPicker: View {
    let product: Product
    let selections: Selections
    let add: (CartLine) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var selected: [String: Set<String>] = [:]

    var body: some View {
        let line = selections.line(for: product, selected: selected)
        StaffNavigation {
            List {
                ForEach(selections.groups) { group in
                    Section {
                        ForEach(group.options) { option in
                            let current = selected[group.id] ?? []
                            let checked = current.contains(option.id)
                            Button {
                                selected[group.id] = group.toggling(option, in: current)
                            } label: {
                                HStack {
                                    Image(systemName: checked ? "checkmark.circle.fill" : "circle")
                                        .font(.title3).foregroundStyle(checked ? Color.accentColor : Color.secondary)
                                    Text(option.name).foregroundStyle(.primary)
                                    Spacer()
                                    if option.priceDelta != 0 {
                                        Text((option.priceDelta > 0 ? "+" : "") + yen(option.priceDelta))
                                            .foregroundStyle(.secondary)
                                    }
                                }.frame(minHeight: 42).contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityAddTraits(checked ? .isSelected : [])
                        }
                    } header: {
                        HStack {
                            Text(group.name)
                            Spacer()
                            if group.minimum > 0 { Text(group.minimum > 1 ? "\(group.minimum) 個以上必須" : "必須") }
                            if group.maxSelect > 1 { Text("最大 \(group.maxSelect) 個") }
                        }.font(.subheadline.bold())
                    }
                }
            }
            .safeAreaInset(edge: .bottom) {
                PrimaryButton(line.map { "\(yen($0.unitPrice)) で追加" } ?? "必須項目を選んでください") {
                    if let line { add(line); dismiss() }
                }
                .disabled(line == nil)
                .keyboardShortcut(.return, modifiers: .command)
                .padding().background(.regularMaterial)
            }
            .navigationTitle(product.name).navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { CancelButton() } }
        }
    }
}
