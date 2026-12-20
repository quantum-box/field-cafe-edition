import SwiftUI

struct TenantPicker: View {
    @EnvironmentObject private var session: StaffSession
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""
    @State private var error: String?

    var body: some View {
        List {
            if let error { Notice(error, retry: { Task { await reload() } }) }
            if session.tenants.isEmpty {
                EmptyState(icon: "building.2", title: "利用できる会社がありません",
                           detail: "下に引いて再読み込みできます。")
            } else {
                let filtered = session.tenants.filter { query.isEmpty || $0.name.localizedCaseInsensitiveContains(query) }
                let pinned = session.pinned.compactMap { id in filtered.first { $0.id == id } }
                let others = filtered.filter { !session.pinned.contains($0.id) }
                if !pinned.isEmpty { Section("ピン留め") { rows(pinned) } }
                if !others.isEmpty { Section("会社一覧") { rows(others) } }
                if filtered.isEmpty { Text("該当する会社がありません。").foregroundStyle(.secondary) }
                if session.tenants.contains(where: \.isDemo) {
                    Text(Tenant.demoNotice).font(.footnote).foregroundStyle(.secondary)
                }
            }
        }
        .searchable(text: $query, prompt: "会社名を検索")
        .refreshable { await reload() }
        .navigationTitle("会社を選択")
        .toolbar {
            ToolbarItem(placement: .navigationBarTrailing) {
                if session.tenant == nil { Button("サインアウト") { session.signOut() } }
            }
        }
        .task { if session.tenant != nil { await reload() } }
    }

    private func rows(_ tenants: [Tenant]) -> some View {
        ForEach(tenants) { tenant in
            HStack {
                Button {
                    if tenant.id != session.tenant?.id { session.select(tenant) }
                    else { dismiss() }
                } label: {
                    HStack {
                        Text(tenant.name)
                        if tenant.isDemo { Text("デモ").font(.caption).foregroundStyle(.secondary) }
                        Spacer()
                        if tenant.id == session.tenant?.id { Image(systemName: "checkmark").foregroundStyle(.tint) }
                    }.frame(minHeight: 44).contentShape(Rectangle())
                }.buttonStyle(.plain)
                let isPinned = session.pinned.contains(tenant.id)
                Button { session.togglePin(tenant) } label: {
                    Image(systemName: isPinned ? "pin.fill" : "pin").frame(width: 44, height: 44)
                }.buttonStyle(.borderless).accessibilityLabel(isPinned ? "ピン留めを外す" : "ピン留め")
            }
        }
    }

    private func reload() async {
        do { try await session.loadTenants(); error = nil }
        catch { if !Task.isCancelled { self.error = message(for: error) } }
    }
}
