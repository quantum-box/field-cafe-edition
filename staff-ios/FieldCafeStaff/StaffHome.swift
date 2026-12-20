import SwiftUI

struct StaffHome: View {
    enum Page: Hashable { case pad, board, history, menu, customers, agent }

    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.horizontalSizeClass) private var sizeClass
    @StateObject private var board: LiveBoard
    @StateObject private var pad: OrderPad
    @StateObject private var catalog: Catalog
    @StateObject private var chat: AgentChat
    @State private var page = Page.pad
    @State private var management = false
    @State private var showMenu = false
    @State private var checking = false
    @State private var fetching = false

    init(client: CafeClient) {
        _board = StateObject(wrappedValue: LiveBoard(client))
        _pad = StateObject(wrappedValue: OrderPad(client))
        _catalog = StateObject(wrappedValue: Catalog(client))
        _chat = StateObject(wrappedValue: AgentChat(client: client))
    }

    var body: some View {
        GeometryReader { geometry in
            let split = geometry.size.width >= 700 && UIDevice.current.userInterfaceIdiom == .pad
            let watch = scenePhase == .active && (split || page == .board)
            HStack(spacing: 0) {
                if split {
                    OrderRail { id in
                        board.selectedID = id
                        management = false
                        page = .board
                    }
                    .frame(width: min(370, max(265, geometry.size.width * 0.31)))
                    Divider()
                }
                // Keep all four tabs reachable in the narrower work area next to the iPad order list.
                tabs(split: split)
                    .environment(\.horizontalSizeClass, .compact)
                    .frame(maxWidth: .infinity)
            }
            .task(id: watch) {
                UIApplication.shared.isIdleTimerDisabled = watch
                if watch { await board.watch() }
            }
            .onDisappear {
                UIApplication.shared.isIdleTimerDisabled = false
                chat.stop()
            }
        }
        .sheet(isPresented: $showMenu) {
            WorkspaceMenu(management: $management, page: $page)
        }
        .alert("注文を更新できませんでした", isPresented: Binding(
            get: { board.actionError != nil }, set: { if !$0 { board.actionError = nil } }
        )) { Button("閉じる", role: .cancel) {} } message: { Text(board.actionError ?? "") }
        .environmentObject(board)
        .environmentObject(pad)
        .environmentObject(catalog)
        .environmentObject(chat)
        .task { await board.loadStores() }
        .task(id: board.store?.id) { try? await pad.loadDiscounts(store: board.store?.id) }
        .onChange(of: pad.draft.lines) { _ in pad.validateDiscount() }
        .task { await catalog.reload() }
        .task { await board.loadSettings() }
    }

    @ViewBuilder
    private func tabs(split: Bool) -> some View {
        if #available(iOS 26.1, *) {
            workspaceTabs(split: split)
                .tabViewBottomAccessory(isEnabled: page == .pad && !management && !pad.draft.lines.isEmpty) {
                    CartBar(checking: $checking, fetching: fetching)
                        .padding(.leading, 16).padding(.trailing, 5)
                }
        } else {
            workspaceTabs(split: split)
        }
    }

    private func workspaceTabs(split: Bool) -> some View {
        TabView(selection: $page) {
            if management {
                tab(.menu, "メニュー", "menucard") { MenuList() }
                tab(.customers, "顧客", "person.2") { CustomerList(client: board.client) }
            } else {
                tab(.pad, "注文入力", "square.and.pencil") {
                    OrderPadView(checking: $checking, fetching: $fetching)
                }
                tab(.board, "注文ボード", "list.bullet.rectangle") { BoardView(split: split) }
                tab(.history, "注文履歴", "clock") { HistoryView() }
            }
            tab(.agent, "Agent", "sparkles") { AgentView() }
        }
    }

    private func tab<Content: View>(_ tag: Page, _ title: String, _ icon: String,
                                     @ViewBuilder content: @escaping () -> Content) -> some View {
        StaffNavigation {
            content()
                .environment(\.horizontalSizeClass, sizeClass)
                .navigationTitle(title)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .navigationBarLeading) {
                        Button { showMenu = true } label: { Image(systemName: "line.3.horizontal") }
                            .accessibilityLabel("サイドメニュー")
                    }
                }
        }
        .tabItem { Label(title, systemImage: icon) }
        .tag(tag)
    }
}

private struct WorkspaceMenu: View {
    @EnvironmentObject private var session: StaffSession
    @EnvironmentObject private var board: LiveBoard
    @Environment(\.dismiss) private var dismiss
    @Binding var management: Bool
    @Binding var page: StaffHome.Page
    @State private var signingOut = false

    var body: some View {
        StaffNavigation {
            List {
                Section {
                    NavigationLink { TenantPicker() } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(board.client.tenant.name).font(.headline)
                            Text(board.client.tenant.environmentLabel + "・会社を切り替え")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    StorePicker()
                    if board.client.tenant.isDemo { Text(Tenant.demoNotice).font(.footnote).foregroundStyle(.secondary) }
                }
                Section("分野") {
                    area("注文", icon: "list.bullet.rectangle", admin: false)
                    area("メニュー・顧客", icon: "menucard", admin: true)
                }
                Section("設定") {
                    NavigationLink { StageEditor() } label: { Label("注文ボードの設定", systemImage: "slider.horizontal.3") }
                    ValueRow("バージョン", Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "")
                    Button("サインアウト", role: .destructive) { signingOut = true }
                }
            }
            .navigationTitle("Field Cafe Staff")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { CloseButton() } }
            .confirmationDialog("この端末からサインアウトしますか？", isPresented: $signingOut, titleVisibility: .visible) {
                Button("サインアウト", role: .destructive) { session.signOut() }
                Button("キャンセル", role: .cancel) {}
            }
        }
    }

    private func area(_ label: String, icon: String, admin: Bool) -> some View {
        Button {
            management = admin
            page = admin ? .menu : .pad
            dismiss()
        } label: {
            HStack {
                Label(label, systemImage: icon).foregroundStyle(.primary)
                Spacer()
                if management == admin { Image(systemName: "checkmark") }
            }.frame(minHeight: 40).contentShape(Rectangle())
        }
    }
}

struct StorePicker: View {
    @EnvironmentObject private var board: LiveBoard
    @State private var choosing = false

    var body: some View {
        if board.stores.count > 1 {
            Button { choosing = true } label: {
                HStack {
                    Image(systemName: "building.2")
                    Text(board.store?.displayName ?? "お店を選ぶ").lineLimit(1)
                    Image(systemName: "chevron.down").font(.caption)
                }.font(.subheadline.weight(.medium)).frame(minHeight: 44)
            }
            .sheet(isPresented: $choosing) {
                StaffNavigation {
                    SearchPicker(items: board.stores, prompt: "お店を検索", name: \.displayName,
                                 selected: board.store?.id) { store in
                        choosing = false
                        guard board.store != store else { return }
                        board.select(store)
                        Task { await board.reload(forceTotals: true) }
                    }
                    .navigationTitle("注文を受けるお店")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar { ToolbarItem(placement: .cancellationAction) { CancelButton() } }
                }
            }
        }
    }
}
