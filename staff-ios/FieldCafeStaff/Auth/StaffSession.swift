import Foundation
import Combine

struct Tenant: Identifiable, Codable, Equatable {
    let id: String
    let name: String
    let platformId: String
    var environment = "production"

    init(id: String, name: String, platformId: String?) {
        self.id = id
        self.name = name.nonBlank.flatMap { $0 == id ? nil : $0 } ?? "名称未設定"
        let platform = platformId?.trimmed ?? ""
        self.platformId = platform.hasPrefix("tn_") && platform.count > 3 ? platform : "tn_01hjjn348rn3t49zz6hvmfq67p"
    }

    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        self.init(id: try fields.decode(String.self, forKey: .id),
                  name: try fields.decodeIfPresent(String.self, forKey: .name) ?? "",
                  platformId: try fields.decodeIfPresent(String.self, forKey: .platformId))
        environment = try fields.decodeIfPresent(String.self, forKey: .environment) ?? "production"
    }

    var isDemo: Bool { id == "tn_01m8f3bmnemvnf3pd3anpjbkpv" }
    var environmentLabel: String {
        if isDemo { return "デモ" }
        return environment == "production" ? "本番" : "サンドボックス"
    }

    static let demoNotice = "デモ用の会社です。誰でも利用でき、入力した内容は消えることがあります。"
}

@MainActor
final class StaffSession: ObservableObject {
    enum Phase { case checking, login, choose, active, recovery }
    @Published private(set) var phase = Phase.checking
    @Published private(set) var tenants: [Tenant] = []
    @Published private(set) var tenant: Tenant?
    @Published private(set) var pinned: [String]
    @Published private(set) var notice: String?

    let http: HTTP
    let cache: StaffCache
    let cognito: Cognito
    private let keychain: Keychain
    private var accessToken: String?
    private var refreshToken: String?
    private var renewing: Task<String, Error>?
    private(set) var generation = UUID()

    init(http: HTTP = HTTP(), keychain: Keychain = Keychain(), cache: StaffCache = StaffCache()) {
        self.http = http
        self.keychain = keychain
        self.cache = cache
        self.cognito = Cognito(http: http)
        pinned = keychain.pinned
    }

    func restore() async {
        guard phase == .checking || phase == .recovery else { return }
        phase = .checking
        notice = nil
        do {
            if accessToken == nil {
                guard let refresh = keychain.refreshToken else { phase = .login; return }
                refreshToken = refresh
                _ = try await renew()
            }
            try await loadTenants()
            if let last = keychain.selected, let current = tenants.first(where: { $0.id == last.id }) {
                select(current)
            } else {
                phase = .choose
            }
        } catch is CancellationError {
            return
        } catch {
            guard phase != .login else { return }
            notice = message(for: error)
            phase = .recovery
        }
    }

    func login(_ tokens: Tokens) async {
        cache.clear()
        keychain.save(nil, as: .tenant)
        accessToken = tokens.access
        refreshToken = tokens.refresh
        keychain.save(tokens.refresh.map { Data($0.utf8) }, as: .refresh)
        phase = .checking
        await restore()
    }

    func loadTenants() async throws {
        struct Membership: Decodable { let stores: [Tenant] }
        let request = try URLRequest(Service.cafe, "/v1/session")
        let response: Membership = try await decode(authorized(request) { try await http.data($0) })
        tenants = response.stores.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
        if let tenant, !tenants.contains(where: { $0.id == tenant.id }) {
            generation = UUID()
            self.tenant = nil
            keychain.save(nil, as: .tenant)
            phase = .choose
        }
    }

    func select(_ selected: Tenant) {
        guard let valid = tenants.first(where: { $0.id == selected.id }) else { return }
        generation = UUID()
        tenant = valid
        keychain.save(try? JSONEncoder().encode(valid), as: .tenant)
        phase = .active
    }

    func togglePin(_ item: Tenant) {
        if pinned.contains(item.id) { pinned.removeAll { $0 == item.id } }
        else { pinned.append(item.id) }
        keychain.save(try? JSONEncoder().encode(pinned), as: .pins)
    }

    func signOut(expired: Bool = false) {
        let old = refreshToken ?? keychain.refreshToken
        generation = UUID()
        renewing?.cancel()
        renewing = nil
        accessToken = nil
        refreshToken = nil
        tenant = nil
        tenants = []
        keychain.save(nil, as: .tenant)
        keychain.save(nil, as: .refresh)
        cache.clear()
        notice = expired ? CafeError.expired.localizedDescription : nil
        phase = .login
        if !expired, let old { Task { [cognito] in await cognito.revoke(old) } }
    }

    // The board, menu and account list can encounter the same expired token at once.
    private func renew() async throws -> String {
        if let renewing { return try await renewing.value }
        guard let refreshToken else { signOut(expired: true); throw CafeError.expired }
        let pending = Task {
            do {
                let tokens = try await cognito.renew(refreshToken)
                try Task.checkCancellation()
                accessToken = tokens.access
                if let rotated = tokens.refresh {
                    self.refreshToken = rotated
                    keychain.save(Data(rotated.utf8), as: .refresh)
                }
                return tokens.access
            } catch CafeError.expired {
                if !Task.isCancelled { signOut(expired: true) }
                throw CafeError.expired
            }
        }
        renewing = pending
        defer { if !pending.isCancelled { renewing = nil } }
        return try await pending.value
    }

    func authorized<T>(_ request: URLRequest, perform: (URLRequest) async throws -> T) async throws -> T {
        guard let original = accessToken else { throw CafeError.expired }
        let scope = generation
        func send(_ token: String) async throws -> T {
            try Task.checkCancellation()
            guard generation == scope else { throw CancellationError() }
            var signed = request
            signed.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            let result = try await perform(signed)
            guard generation == scope else { throw CancellationError() }
            return result
        }

        do { return try await send(original) }
        catch CafeError.expired {
            guard scope == generation else { throw CancellationError() }
            let replacement: String
            if let latest = accessToken, latest != original { replacement = latest }
            else { replacement = try await renew() }
            do { return try await send(replacement) }
            catch CafeError.expired {
                if scope == generation { signOut(expired: true) }
                throw CafeError.expired
            }
        }
    }
}
