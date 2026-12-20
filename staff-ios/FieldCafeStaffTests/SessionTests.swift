import XCTest
@testable import FieldCafeStaff

private final class SessionTransport: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        let (status, body) = response()
        let reply = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil,
                                    headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: reply, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    private func response() -> (Int, String) {
        let auth = request.value(forHTTPHeaderField: "Authorization")
        let target = request.value(forHTTPHeaderField: "X-Amz-Target")
        if target?.hasSuffix(".InitiateAuth") == true {
            if body.contains("USER_PASSWORD_AUTH") {
                return (200, #"{"ChallengeName":"SOFTWARE_TOKEN_MFA","ChallengeParameters":{"USER_ID_FOR_SRP":"username"},"Session":"challenge"}"#)
            }
            return (200, #"{"AuthenticationResult":{"AccessToken":"renewed","RefreshToken":"rotated"}}"#)
        }
        if target?.hasSuffix(".RespondToAuthChallenge") == true {
            guard body.contains("username"), body.contains("challenge"), body.contains("123456") else { return (400, "{}") }
            return (200, #"{"AuthenticationResult":{"AccessToken":"first","RefreshToken":"initial"}}"#)
        }
        if target?.hasSuffix(".RevokeToken") == true { return (200, "{}") }
        if request.url?.path == "/v1/session", auth != nil {
            return (200, #"{"stores":[{"id":"tn_a","name":"店舗 A","platformId":"tn_platform"},{"id":"tn_b","name":"店舗 B"}]}"#)
        }
        guard request.value(forHTTPHeaderField: "x-operator-id") == "tn_a" else { return (403, "{}") }
        switch request.url?.path {
        case "/v1/order-stores" where auth == "Bearer renewed":
            return (200, #"[{"id":"shop","name":"店舗"}]"#)
        case "/v1/menu/discounts" where auth == "Bearer first" && request.url?.query == "store_id=shop":
            let list = #"{"storeId":"shop","products":[],"categories":[],"variants":[],"rules":"#
            if request.httpMethod == "GET" { return (200, list + "[]}") }
            guard request.httpMethod == "PUT",
                  var rule = try? JSONDecoder().decode(DiscountRule.self, from: Data(body.utf8)),
                  rule.valid, rule.revision == 0 ? rule.id.isEmpty : rule.id == "discount_1" && rule.revision == 1
            else { return (409, "{}") }
            rule.id = "discount_1"
            rule.revision += 1
            guard let data = try? JSONEncoder().encode([rule]) else { return (500, "{}") }
            return (200, list + String(decoding: data, as: UTF8.self) + "}")
        case "/v1/orders" where auth == "Bearer offline": return (503, "{}")
        case "/v1/orders" where auth == "Bearer rejected": return (422, "{}")
        default: return (401, "{}")
        }
    }

    private var body: String {
        if let data = request.httpBody { return String(decoding: data, as: UTF8.self) }
        guard let input = request.httpBodyStream else { return "" }
        input.open()
        defer { input.close() }
        var bytes = [UInt8](repeating: 0, count: 4096)
        let length = input.read(&bytes, maxLength: bytes.count)
        return String(decoding: bytes.prefix(max(0, length)), as: UTF8.self)
    }
}

final class SessionTests: XCTestCase {
    @MainActor
    private func isolatedSession(_ keychain: Keychain) -> StaffSession {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [SessionTransport.self]
        return StaffSession(http: HTTP(session: URLSession(configuration: config)), keychain: keychain,
                            cache: StaffCache(folder: "tests-" + UUID().uuidString))
    }

    @MainActor
    func testRegisterAndEditStoreDiscountInvalidatesSelection() async throws {
        let session = isolatedSession(Keychain(service: "tests." + UUID().uuidString))
        defer { session.signOut() }
        await session.login(Tokens(access: "first", refresh: nil))
        let tenant = try XCTUnwrap(session.tenants.first)
        session.select(tenant)
        let pad = OrderPad(CafeClient(session: session, tenant: tenant))
        try await pad.loadDiscounts(store: "shop")
        XCTAssertEqual(pad.discounts?.rules.count, 0)
        try await pad.loadDiscounts(store: "shop", saving: DiscountRule(name: "朝割", value: 50))
        var rule = try XCTUnwrap(pad.discounts?.rules.first)
        XCTAssertEqual(rule.revision, 1)
        pad.draft.add(CartLine(productId: "tea", name: "紅茶", unitPrice: 400))
        pad.draft.discount = DiscountSelection(store: "shop", id: rule.id, revision: rule.revision)
        XCTAssertEqual(pad.payable, 350)
        rule.value = 100
        try await pad.loadDiscounts(store: "shop", saving: rule)
        XCTAssertEqual(pad.discounts?.rules.first?.revision, 2)
        XCTAssertEqual(pad.discounts?.rules.first?.value, 100)
        XCTAssertNil(pad.draft.discount)
        XCTAssertNotNil(pad.discountNotice)
        XCTAssertEqual(pad.payable, 400)
    }

    @MainActor
    func testSignInMFAAndRefreshOn401() async throws {
        let keychain = Keychain(service: "tests." + UUID().uuidString)
        let session = isolatedSession(keychain)
        defer { session.signOut() }
        await session.restore()
        XCTAssertEqual(session.phase, .login)
        let challenge = try await session.cognito.signIn(email: "staff@example.org", password: "test")
        guard case let .needsCode(code) = challenge else { return XCTFail("MFA is required") }
        let login = try await session.cognito.confirm(code, digits: "123456")
        await session.login(login)
        XCTAssertEqual(session.phase, .choose)
        let tenant = try XCTUnwrap(session.tenants.first)
        session.select(tenant)
        let client = CafeClient(session: session, tenant: tenant)
        let stores: [Store] = try await client.get("/v1/order-stores")
        XCTAssertEqual(stores.first?.id, "shop")
        XCTAssertEqual(keychain.refreshToken, "rotated")
        let field = try URLRequest(Service.field, "/v1/test")
        let signed: URLRequest = try await client.authorize(field) { $0 }
        XCTAssertEqual(signed.value(forHTTPHeaderField: "x-operator-id"), "tn_a")
        XCTAssertEqual(signed.value(forHTTPHeaderField: "x-platform-id"), "tn_platform")
        XCTAssertEqual(signed.value(forHTTPHeaderField: "Authorization"), "Bearer renewed")
        do {
            let _: Empty = try await client.get("/v1/revoked")
            XCTFail("Expired renewal should sign out")
        } catch CafeError.expired {
            XCTAssertEqual(session.phase, .login)
            XCTAssertNil(keychain.refreshToken)
        }
    }

    @MainActor
    func testRestoresLegacySelectionOnlyWhenMembershipIsCurrent() async throws {
        let keychain = Keychain(service: "tests." + UUID().uuidString)
        let session = isolatedSession(keychain)
        defer { session.signOut(); keychain.save(nil, as: .pins) }
        XCTAssertTrue(keychain.save(Data("old".utf8), as: .refresh))
        XCTAssertTrue(keychain.save(Data(#"{"id":"tn_a","name":"Old","environment":"production","platformId":"tn_old"}"#.utf8), as: .tenant))
        XCTAssertTrue(keychain.save(Data(#"["tn_b"]"#.utf8), as: .pins))
        let restored = isolatedSession(keychain)
        await restored.restore()
        XCTAssertEqual(restored.phase, .active)
        XCTAssertEqual(restored.tenant?.name, "店舗 A")
        XCTAssertEqual(restored.tenant?.platformId, "tn_platform")
        XCTAssertEqual(restored.pinned, ["tn_b"])
        XCTAssertEqual(keychain.refreshToken, "rotated")
        XCTAssertTrue(keychain.save(Data(#"{"id":"tn_removed","name":"Removed","platformId":"tn_old"}"#.utf8), as: .tenant))
        await session.restore()
        XCTAssertEqual(session.phase, .choose)
        XCTAssertNil(session.tenant)
    }

    @MainActor
    func testSwitchDiscardsInFlightResponseAndSeparatesDrafts() async throws {
        let session = isolatedSession(Keychain(service: "tests." + UUID().uuidString))
        defer { session.signOut() }
        await session.login(Tokens(access: "first", refresh: nil))
        let first = try XCTUnwrap(session.tenants.first)
        let second = try XCTUnwrap(session.tenants.last)
        session.select(first)
        let old = CafeClient(session: session, tenant: first)
        let pad = OrderPad(old)
        pad.draft.add(CartLine(productId: "tea", name: "紅茶", unitPrice: 480))
        let request = try URLRequest(Service.cafe, "/v1/menu")
        do {
            let _: String = try await old.authorize(request) { _ in
                session.select(second)
                return "stale result"
            }
            XCTFail("Cross-tenant response should not reach the screen")
        } catch is CancellationError {}
        XCTAssertFalse(old.isCurrent)
        XCTAssertTrue(OrderPad(CafeClient(session: session, tenant: second)).draft.lines.isEmpty)
        session.select(first)
        XCTAssertEqual(OrderPad(CafeClient(session: session, tenant: first)).draft.total, 480)
        XCTAssertFalse(old.isCurrent)
    }

    @MainActor
    func testMidnightDoesNotDiscardUnconfirmedCheckout() async throws {
        let session = isolatedSession(Keychain(service: "tests." + UUID().uuidString))
        defer { session.signOut() }
        await session.login(Tokens(access: "offline", refresh: nil))
        let tenant = try XCTUnwrap(session.tenants.first)
        session.select(tenant)
        let client = CafeClient(session: session, tenant: tenant)
        let pad = OrderPad(client)
        pad.draft.add(CartLine(productId: "tea", name: "紅茶", unitPrice: 480))
        pad.draft.date = "2024-01-01"
        pad.draft.awaitingConfirmation = true
        XCTAssertFalse(pad.startNewDayIfNeeded())
        XCTAssertTrue(OrderPad(client).draft.awaitingConfirmation)
        pad.draft.awaitingConfirmation = false
        XCTAssertTrue(pad.startNewDayIfNeeded())
        XCTAssertTrue(pad.draft.lines.isEmpty)
    }

    @MainActor
    func testUncertainOrderIsNotRetriedAfterReopening() async throws {
        for token in ["offline", "rejected"] {
            let session = isolatedSession(Keychain(service: "tests." + UUID().uuidString))
            defer { session.signOut() }
            await session.login(Tokens(access: token, refresh: nil))
            let tenant = try XCTUnwrap(session.tenants.first)
            session.select(tenant)
            let client = CafeClient(session: session, tenant: tenant)
            let pad = OrderPad(client)
            pad.draft.add(CartLine(productId: "tea", name: "紅茶", unitPrice: 480))
            let order = await pad.submit(store: nil)
            XCTAssertNil(order)
            XCTAssertEqual(OrderPad(client).draft.awaitingConfirmation, token == "offline")
            XCTAssertEqual(pad.error == nil, token == "offline")
            let board = LiveBoard(client)
            board.accept(ticket())
            board.accept(ticket())
            XCTAssertEqual(board.today.count, 1)
            XCTAssertEqual(board.history.count, 1)
        }
    }
}
