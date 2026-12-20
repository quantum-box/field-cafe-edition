import Foundation

enum Service {
    static let cafe = URL(string: "https://fieldcafe-api.txcloud.app")!
    static let field = URL(string: "https://tachyon-field-api.txcloud.app")!
    static let stream = URL(string: "https://field-agent-stream.txcloud.app")!
}

enum CafeError: LocalizedError, Equatable {
    case invalidResponse
    case rejected(Int, String)
    case expired
    case input(String)

    var errorDescription: String? {
        switch self {
        case .invalidResponse: return "応答を読み取れませんでした。最新の状態を確認してください。"
        case .expired: return "サインインの有効期限が切れました。もう一度サインインしてください。"
        case let .input(text): return text
        case let .rejected(status, reason):
            if status == 403 { return "この操作を行う権限がありません。" }
            if status == 429 { return "混み合っています。少し待ってからもう一度お試しください。" }
            let translations = [
                "Give either discountYen or discountPercent": "円か % のどちらか一方で入力してください。",
                "Discount must be a positive whole-yen amount": "値引きは 1 円単位で入力してください。",
                "Discount percent must be between 1 and 100": "割合は 1〜100% で入力してください。",
                "Discount cannot exceed the order total": "値引きが合計より大きくなっています。",
                "Discount rounds to zero yen": "この割合だと値引きが 0 円になります。",
                "Only an unpaid counter order": "会計前の注文だけ値引きできます。",
                "Today's counter is closed": "今日のレジはすでに締めています。",
                "Order changed": "ほかの端末で注文が変わりました。最新の内容を確認してください。"
            ]
            if let match = translations.first(where: { reason.contains($0.key) }) { return match.value }
            switch status {
            case 404: return "対象が見つかりません。最新の一覧を確認してください。"
            case 409: return "ほかの端末で内容が変わりました。最新の状態を確認してください。"
            case 400, 422:
                if let reason = Self.userFacingReason(reason) { return reason }
                return "入力内容を確認して、もう一度お試しください。"
            default: return "サーバーに接続できませんでした。しばらくしてからお試しください。"
            }
        }
    }

    // Upstream diagnostics can contain IDs. Only show short Japanese messages.
    static func userFacingReason(_ reason: String?) -> String? {
        guard let reason = reason?.nonBlank, reason.count < 160,
              reason.range(of: "[ぁ-んァ-ヶ一-龯]", options: .regularExpression) != nil,
              reason.range(of: #"[a-zA-Z0-9_]{3,}|[{}<>]"#, options: .regularExpression) == nil else { return nil }
        return reason
    }

    // A write may have succeeded even if its response was lost or malformed.
    static func uncertain(_ error: Error) -> Bool {
        switch error {
        case let CafeError.rejected(status, _): return status >= 500
        case CafeError.expired, CafeError.input: return false
        default: return true
        }
    }
}

func message(for error: Error) -> String {
    if let known = error as? CafeError { return known.localizedDescription }
    if error is URLError { return "通信できません。ネットワークの接続を確認してください。" }
    return "処理を完了できませんでした。もう一度お試しください。"
}

func decode<T: Decodable>(_ data: Data) throws -> T {
    do { return try JSONDecoder().decode(T.self, from: data) }
    catch { throw CafeError.invalidResponse }
}

struct Empty: Codable {}

extension URLRequest {
    init(_ base: URL, _ path: String, method: String = "GET", query: [URLQueryItem] = []) throws {
        guard var parts = URLComponents(url: base, resolvingAgainstBaseURL: false),
              path.first == "/", !path.contains("?"), !path.contains("#") else { throw CafeError.invalidResponse }
        parts.path = path
        parts.queryItems = query.isEmpty ? nil : query
        guard let url = parts.url else { throw CafeError.invalidResponse }
        self.init(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        httpMethod = method
        setValue("application/json", forHTTPHeaderField: "Accept")
    }

    mutating func json(_ value: some Encodable) throws {
        httpBody = try JSONEncoder().encode(value)
        setValue("application/json", forHTTPHeaderField: "Content-Type")
    }
}

struct HTTP: Sendable {
    let session: URLSession

    init(session: URLSession = URLSession(configuration: .ephemeral)) {
        self.session = session
    }

    func response(_ request: URLRequest) async throws -> (Data, Int) {
        try Task.checkCancellation()
        let (data, response) = try await session.data(for: request)
        guard let status = (response as? HTTPURLResponse)?.statusCode else { throw CafeError.invalidResponse }
        return (data, status)
    }

    func data(_ request: URLRequest) async throws -> Data {
        let (data, status) = try await response(request)
        if status == 401 { throw CafeError.expired }
        guard (200..<300).contains(status) else {
            let body = try? JSONDecoder().decode(Failure.self, from: data)
            throw CafeError.rejected(status, body?.message ?? body?.error ?? "")
        }
        return data
    }

    // Signed uploads go directly to storage, without a staff Bearer or tenant header.
    func upload(_ bytes: Data, to url: URL, as mime: String) async throws {
        guard url.scheme == "https" else { throw CafeError.invalidResponse }
        var request = URLRequest(url: url, timeoutInterval: 300)
        request.httpMethod = "PUT"
        request.httpBody = bytes
        request.setValue(mime, forHTTPHeaderField: "Content-Type")
        _ = try await data(request)
    }

    private struct Failure: Decodable { let message: String?; let error: String? }
}

/// Each screen keeps the tenant with which it was opened, even if a request is in flight.
@MainActor
struct CafeClient {
    let session: StaffSession
    let tenant: Tenant
    let generation: UUID

    init(session: StaffSession, tenant: Tenant) {
        self.session = session
        self.tenant = tenant
        self.generation = session.generation
    }

    var isCurrent: Bool { session.generation == generation && session.tenant?.id == tenant.id }

    func authorize<T>(_ request: URLRequest, perform: (URLRequest) async throws -> T) async throws -> T {
        guard isCurrent else { throw CancellationError() }
        var request = request
        request.setValue(tenant.id, forHTTPHeaderField: "x-operator-id")
        if request.url?.host != Service.cafe.host {
            request.setValue(tenant.platformId, forHTTPHeaderField: "x-platform-id")
        }
        let result = try await session.authorized(request, perform: perform)
        guard isCurrent else { throw CancellationError() }
        return result
    }

    func data(_ request: URLRequest) async throws -> Data {
        try await authorize(request) { try await session.http.data($0) }
    }

    func get<T: Decodable>(_ path: String, query: [URLQueryItem] = []) async throws -> T {
        var request = try URLRequest(Service.cafe, path, query: query)
        if path == "/v1/customers" || path.hasPrefix("/v1/customers/") {
            request.setValue("1", forHTTPHeaderField: "x-field-cafe-nullable-dog-age")
        }
        return try await decode(data(request))
    }

    func send<T: Decodable>(_ method: String, _ path: String, _ body: some Encodable, query: [URLQueryItem] = []) async throws -> T {
        var request = try URLRequest(Service.cafe, path, method: method, query: query)
        try request.json(body)
        let result = try await data(request)
        if let event = BoardEvent.mutation(method, path) {
            Task { _ = try? await boardPost(event.rawValue) }
        }
        return try decode(result)
    }

    func delete(_ path: String) async throws {
        _ = try await data(URLRequest(Service.cafe, path, method: "DELETE"))
    }
}
