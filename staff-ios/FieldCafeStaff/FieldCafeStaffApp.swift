import SwiftUI

@main
struct FieldCafeStaffApp: App {
    @StateObject private var session: StaffSession

    init() {
        #if DEBUG && targetEnvironment(simulator)
        if ProcessInfo.processInfo.arguments.contains("--staff-ui-testing") || NSClassFromString("XCTestCase") != nil {
            _session = StateObject(wrappedValue: SimulatorCafe.makeSession())
            return
        }
        #endif
        _session = StateObject(wrappedValue: StaffSession())
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(session)
                .environment(\.locale, Locale(identifier: "ja_JP"))
                .environment(\.timeZone, Japan.timeZone)
        }
    }
}

private struct RootView: View {
    @EnvironmentObject private var session: StaffSession

    var body: some View {
        Group {
            switch session.phase {
            case .checking:
                ProgressView("サインインを確認中…")
            case .login:
                LoginView()
            case .recovery:
                VStack(spacing: 18) {
                    Text("サインインを確認できませんでした").font(.headline)
                    if let notice = session.notice { Text(notice).foregroundStyle(.secondary) }
                    PrimaryButton("もう一度試す") { Task { await session.restore() } }
                    Button("サインインし直す") { session.signOut() }
                }.padding().frame(maxWidth: 400)
            case .choose:
                StaffNavigation { TenantPicker() }
            case .active:
                if let tenant = session.tenant {
                    StaffHome(client: CafeClient(session: session, tenant: tenant))
                        .id(session.generation)
                }
            }
        }
        .task { await session.restore() }
    }
}
