import XCTest
@testable import FieldCafeStaff

/// Requests stay paused until the test releases them. There is no live API fallback.
private final class BoardTransport: URLProtocol, @unchecked Sendable {
    // URLProtocol starts on a Foundation thread. The test owns the response on the main actor.
    private struct Pending: @unchecked Sendable { let request: BoardTransport }
    @MainActor static var receive: ((BoardTransport) -> Void)?
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        if path == "/v1/session" {
            json(#"{"stores":[{"id":"tn_a","name":"本店"},{"id":"tn_b","name":"別会社"}]}"#)
        } else if path == "/v1/counter/day" {
            json(#"{"orderCount":2,"guestCount":0,"orderTotal":0}"#)
        } else if path == "/v1/order-board" {
            reply(BoardSettings.defaults)
        } else if path.hasPrefix("/v1/menu"), !path.hasSuffix("/availability"), !path.contains("/selections/") {
            json(#"{"items":[],"categories":[]}"#)
        } else {
            let pending = Pending(request: self)
            Task { @MainActor in BoardTransport.receive?(pending.request) }
        }
    }

    var path: String { request.url?.path ?? "" }

    var body: [String: Any] {
        var bytes = request.httpBody ?? Data()
        if let stream = request.httpBodyStream {
            stream.open()
            defer { stream.close() }
            var buffer = [UInt8](repeating: 0, count: 2048)
            let count = stream.read(&buffer, maxLength: buffer.count)
            if count > 0 { bytes = Data(buffer.prefix(count)) }
        }
        return (try? JSONSerialization.jsonObject(with: bytes)) as? [String: Any] ?? [:]
    }

    func reply(_ value: some Encodable) {
        json(String(decoding: try! JSONEncoder().encode(value), as: UTF8.self))
    }

    func json(_ json: String, status: Int = 200) {
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil,
                                       headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(json.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}

@MainActor
private final class Fixture {
    let session: StaffSession
    let client: CafeClient
    let board: LiveBoard
    private(set) var requests: [BoardTransport] = []
    private(set) var boardChanges = 0

    init() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [BoardTransport.self]
        let key = "board-tests-" + UUID().uuidString
        session = StaffSession(http: HTTP(session: URLSession(configuration: config)),
                               keychain: Keychain(service: key), cache: StaffCache(folder: key))
        await session.login(Tokens(access: "unit", refresh: nil))
        let shop = try XCTUnwrap(session.tenants.first { $0.id == "tn_a" })
        session.select(shop)
        client = CafeClient(session: session, tenant: shop)
        board = LiveBoard(client)
        BoardTransport.receive = { [weak self] transport in
            // Board hints are independent of the order writes paused by these tests.
            if transport.path == "/api/order-staff/board/changed" {
                let request = transport.request
                XCTAssertEqual(request.url?.absoluteString, "https://fieldcafe.txcloud.app/api/order-staff/board/changed")
                XCTAssertEqual(request.httpMethod, "POST")
                XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer unit")
                XCTAssertEqual(request.value(forHTTPHeaderField: "x-operator-id"), shop.id)
                self?.boardChanges += 1
                transport.json("", status: 204)
            } else {
                self?.requests.append(transport)
            }
        }
    }

    func close() {
        BoardTransport.receive = nil
        session.signOut()
        for request in requests { request.json("{}", status: 500) }
    }

    func wait(until ready: () -> Bool, file: StaticString = #filePath, line: UInt = #line) async throws {
        let deadline = ContinuousClock.now + .seconds(8)
        while !ready() {
            if ContinuousClock.now >= deadline {
                XCTFail("Waiting for test response. Outstanding paths: \(requests.map(\.path))", file: file, line: line)
                throw CafeError.invalidResponse
            }
            try await Task.sleep(for: .milliseconds(5))
        }
    }

    func take(_ path: String, file: StaticString = #filePath, line: UInt = #line) async throws -> BoardTransport {
        try await wait(until: { self.requests.contains { $0.path == path } }, file: file, line: line)
        let index = try XCTUnwrap(requests.firstIndex { $0.path == path }, file: file, line: line)
        return requests.remove(at: index)
    }

    func confirmOrder(_ id: String, file: StaticString = #filePath, line: UInt = #line) async throws {
        let read = try await take("/v1/orders/\(id)", file: file, line: line)
        XCTAssertFalse(board.syncing(id), file: file, line: line)
        XCTAssertEqual(read.request.httpMethod, "GET", file: file, line: line)
        read.reply(try XCTUnwrap(board.find(id), file: file, line: line))
    }
}

final class OptimisticBoardTests: XCTestCase {
    @MainActor
    func testCardAppearsBeforePendingReadAndSurvivesItsStaleResponse() async throws {
        let f = try await Fixture()
        defer { f.close() }
        let poll = Task { await f.board.reload() }
        let read = try await f.take("/v1/orders")
        let card = CreatedCard(type: "created", storeKey: "hash", order: ticket(channel: "self"))
        XCTAssertNil(card.resolved(in: [:]))
        let order = try XCTUnwrap(card.resolved(in: ["hash": "shop"]))
        f.board.receiveNew(order)
        f.board.receiveNew(ticket(amount: 900))
        XCTAssertEqual(f.board.visible, [order])
        read.json(#"{"orders":[]}"#)
        await poll.value
        XCTAssertEqual(f.board.visible, [order])
    }

    private let discounted = #"{"version":5,"total":500000000,"discount":50000000,"registeredDiscount":{"rule":{"name":"朝割"}},"storeId":"shop","status":"placed","paymentStatus":"unpaid","items":[{"itemId":"one-line","name":"紅茶","quantity":1}]}"#

    @MainActor
    func testCancelDiscountedOrderChecksCounterAndRecoversLostReplyWithoutResending() async throws {
        let f = try await Fixture()
        defer { f.close() }
        let original: Counter = try decode(Data(discounted.utf8))
        for lost in [false, true] {
            let task = Task { try await f.client.cancelUnpaidOrder("one", original: original) }
            let read = try await f.take("/v1/orders/one/counter")
            XCTAssertEqual(read.request.httpMethod, "GET")
            read.json(discounted)
            let cancel = try await f.take("/v1/orders/one/cancel")
            XCTAssertEqual(cancel.request.httpMethod, "POST")
            if lost {
                cancel.json("{}", status: 502)
                let check = try await f.take("/v1/orders/one/counter")
                check.json(discounted.replacingOccurrences(of: "placed", with: "cancelled"))
            } else {
                cancel.reply(ticket(status: "cancelled"))
            }
            try await task.value
            XCTAssertTrue(f.requests.isEmpty)
        }
    }

    @MainActor
    func testOrderChangedOrPaidWhileConfirmingCancellationStopsBeforePost() async throws {
        let f = try await Fixture()
        defer { f.close() }
        let original: Counter = try decode(Data(discounted.utf8))
        for (before, after) in [("unpaid", "paid"), ("placed", "picked_up"), (#""version":5"#, #""version":6"#)] {
            let changed = discounted.replacingOccurrences(of: before, with: after)
            BoardTransport.receive = { request in
                guard request.path == "/v1/orders/one/counter", request.request.httpMethod == "GET" else {
                    XCTFail("Unexpected write to \(request.path)")
                    request.json("{}", status: 409)
                    return
                }
                request.json(changed)
            }
            do {
                try await f.client.cancelUnpaidOrder("one", original: original)
                XCTFail("Cancellation must stop when the counter changed")
            } catch CafeError.input { }
            XCTAssertTrue(f.requests.isEmpty)
        }
    }

    @MainActor
    func testRapidTapsProjectEverywhereAndReconcileAfterStaleReads() async throws {
        let f = try await Fixture()
        defer { f.close() }
        let board = f.board
        var order = ticket()
        order.items.append(ticket("two").items[0])
        board.accept(order)
        let a = order.items[0], b = order.items[1]
        board.toggle(a, on: order)
        // The transport has not even started. Today's card, iPad rail and history must already agree.
        XCTAssertEqual(board.today.first?.servedItemIds, [a.itemId])
        XCTAssertEqual(board.visibleHistory.first?.servedItemIds, [a.itemId])
        XCTAssertTrue(board.syncing(order.id))
        let first = try await f.take("/v1/orders/one/board-served")
        let body = first.body
        XCTAssertEqual(body["itemId"] as? String, a.itemId)
        XCTAssertEqual(body["served"] as? Bool, true)

        board.toggle(b, on: order)
        XCTAssertEqual(board.find(order.id)?.status, "picked_up")
        XCTAssertEqual(board.find(order.id)?.open, false)
        // Callbacks can hold the pre-render value. Each tap must use the latest local state.
        board.toggle(a, on: order)
        board.toggle(a, on: order)
        board.toggle(a, on: order)
        XCTAssertEqual(board.find(order.id)?.servedItemIds, [b.itemId])
        XCTAssertEqual(board.today.first?.status, "placed")
        let poll = Task { await board.reload() }
        let refresh = try await f.take("/v1/orders")
        refresh.reply(["orders": [order, ticket("other")]])
        await poll.value
        XCTAssertNotNil(board.find("other"))
        XCTAssertEqual(board.find(order.id)?.servedItemIds, [b.itemId])
        let disk: [Order]? = f.session.cache.read("today", for: f.client.tenant)
        XCTAssertEqual(disk?.first?.servedItemIds, [])
        XCTAssertTrue(f.requests.isEmpty)

        first.reply(["servedItemIds": [a.itemId]])
        let second = try await f.take("/v1/orders/one/board-served")
        XCTAssertEqual(second.body["itemId"] as? String, b.itemId)
        XCTAssertEqual(board.visible.first?.servedItemIds, [b.itemId])
        second.reply(["servedItemIds": [a.itemId, b.itemId]])
        let last = try await f.take("/v1/orders/one/board-served")
        XCTAssertEqual(last.body["served"] as? Bool, false)
        XCTAssertEqual(board.find(order.id)?.open, true)
        let history = Task { await board.loadHistory() }
        let oldHistory = try await f.take("/v1/orders")
        last.reply(["servedItemIds": [b.itemId]])
        try await f.wait { !board.syncing(order.id) }
        oldHistory.reply(["orders": [order]])
        await history.value
        XCTAssertEqual(board.history.first?.servedItemIds, [b.itemId])
        XCTAssertEqual(board.today.first?.servedItemIds, [b.itemId])
        try await f.confirmOrder(order.id)
        XCTAssertTrue(f.requests.isEmpty)
        XCTAssertNil(board.actionError)
    }

    @MainActor
    func testHistoryOnlyCheckFetchesOtherTerminalsChangesWithoutPolling() async throws {
        let f = try await Fixture()
        defer { f.close() }
        let board = f.board
        var order = ticket()
        order.items.append(ticket("two").items[0])
        let history = Task { await board.loadHistory() }
        try await f.take("/v1/orders").reply(["orders": [order]])
        await history.value
        XCTAssertTrue(board.today.isEmpty)
        board.toggle(order.items[0], on: order)
        let check = try await f.take("/v1/orders/one/board-served")
        var changed = order
        changed.items.append(ticket("extra").items[0])
        changed.tableNumber = "B2"
        changed.servedItemIds = ["one-line"]
        check.reply(["servedItemIds": changed.servedItemIds])
        let read = try await f.take("/v1/orders/one")
        XCTAssertFalse(board.syncing(order.id))
        XCTAssertEqual(board.find(order.id)?.servedItemIds, changed.servedItemIds)
        read.reply(changed)
        try await f.wait { board.find(order.id)?.items.count == 3 }
        XCTAssertEqual(board.visibleHistory.first?.tableNumber, "B2")
        XCTAssertEqual(board.find(order.id), changed)
        XCTAssertTrue(board.today.isEmpty)
        XCTAssertTrue(f.requests.isEmpty)
    }

    @MainActor
    func testOlderDetailReadDoesNotReplaceNewItemsSeenInAPoll() async throws {
        let f = try await Fixture()
        defer { f.close() }
        let order = ticket()
        f.board.accept(order)
        let detail = Task { await f.board.refreshOrder(order.id) }
        let stale = try await f.take("/v1/orders/one")
        var changed = order
        changed.items.append(ticket("another").items[0])
        let poll = Task { await f.board.reload() }
        try await f.take("/v1/orders").reply(["orders": [changed]])
        await poll.value
        stale.reply(order)
        let applied = await detail.value
        XCTAssertFalse(applied)
        XCTAssertEqual(f.board.find(order.id), changed)
    }

    @MainActor
    func testUndoDoesNotWaitForReconciliationOrAcceptItsLateResponse() async throws {
        let f = try await Fixture()
        defer { f.close() }
        let b = f.board
        var order = ticket()
        order.items.append(ticket("extra").items[0])
        b.accept(order)
        b.toggle(order.items[0], on: order)
        try await f.take("/v1/orders/one/board-served").reply(["servedItemIds": ["one-line"]])
        let stale = try await f.take("/v1/orders/one")
        let checked = try XCTUnwrap(b.find(order.id))
        b.toggle(order.items[0], on: checked)
        XCTAssertEqual(b.today.first?.servedItemIds, [])
        try await f.take("/v1/orders/one/board-served").json(#"{"servedItemIds":[]}"#)
        let latest = try await f.take("/v1/orders/one")
        stale.reply(checked)
        order.guestCount = 2
        latest.reply(order)
        try await f.wait { b.today.first?.guestCount == 2 }
        XCTAssertEqual(b.today.first?.servedItemIds, [])
        XCTAssertEqual(b.history.first, order)
        XCTAssertTrue(f.requests.isEmpty)
    }

    @MainActor
    func testHandoverStaysVisibleWhileServerSkipsAndRepeatsStages() async throws {
        let f = try await Fixture()
        defer { f.close() }
        var order = ticket()
        order.guestCount = 3
        let b = f.board
        var settings = BoardSettings.defaults
        settings.stages.insert(BoardStage(id: "bar", label: "ドリンク", status: "preparing"), at: 3)
        b.applySettings(settings)
        b.accept(order)
        b.toggle(order.items[0], on: order)
        XCTAssertEqual(b.find(order.id)?.boardStageId, "picked_up")
        XCTAssertEqual(b.find(order.id)?.allServed, true)
        let mark = try await f.take("/v1/orders/one/board-served")
        mark.reply(["servedItemIds": ["one-line"]])
        for (from, to) in [("placed", "preparing"), ("preparing", "bar"), ("bar", "ready"), ("ready", "picked_up")] {
            let step = try await f.take("/v1/orders/one/board-advance")
            XCTAssertEqual(step.body["fromStageId"] as? String, from)
            XCTAssertEqual(b.find(order.id)?.status, "picked_up")
            XCTAssertEqual(b.find(order.id)?.open, false)
            var next = ticket(status: to == "bar" ? "preparing" : to)
            next.boardStageId = to
            if to == "picked_up" { next.servedItemIds = ["one-line"] }
            step.reply(next)
        }
        try await f.wait { !b.syncing(order.id) }
        XCTAssertEqual(b.history.first?.guestCount, 3)
        XCTAssertEqual(b.find(order.id)?.status, "picked_up")
        try await f.confirmOrder(order.id)
        XCTAssertTrue(f.requests.isEmpty)
    }

    @MainActor
    func testUndoStopsAutomaticHandoverAndOtherTicketsDoNotWait() async throws {
        let f = try await Fixture()
        defer { f.close() }
        let order = ticket(), other = ticket("other")
        let b = f.board
        b.accept(order)
        b.accept(other)
        b.toggle(order.items[0], on: order)
        try await f.take("/v1/orders/one/board-served").reply(["servedItemIds": ["one-line"]])
        let advancing = try await f.take("/v1/orders/one/board-advance")
        b.toggle(order.items[0], on: order)
        XCTAssertEqual(b.find(order.id)?.open, true)
        b.advance(other)
        XCTAssertEqual(b.find(other.id)?.status, "confirmed")
        try await f.take("/v1/orders/other/board-advance").reply(ticket("other", status: "confirmed"))
        try await f.wait { !b.syncing(other.id) }
        XCTAssertTrue(b.syncing(order.id))
        advancing.reply(ticket(status: "confirmed"))
        let undo = try await f.take("/v1/orders/one/board-served")
        XCTAssertEqual(undo.body["served"] as? Bool, false)
        undo.json(#"{"servedItemIds":[]}"#)
        try await f.wait { !b.syncing(order.id) }
        XCTAssertEqual(b.find(order.id)?.status, "confirmed")
        XCTAssertEqual(b.find(order.id)?.servedItemIds, [])
        XCTAssertNil(b.actionError)
        try await f.confirmOrder(order.id)
        XCTAssertTrue(f.requests.isEmpty)
    }

    @MainActor
    func testFailureRollsBackOnlyRejectedCheckAndCancelsPayment() async throws {
        let f = try await Fixture()
        defer { f.close() }
        let b = f.board
        var order = ticket()
        order.items.append(ticket("second").items[0])
        b.accept(order)
        b.toggle(order.items[0], on: order)
        b.toggle(order.items[1], on: order)
        b.pay(order, method: "cash")
        XCTAssertEqual(b.find(order.id)?.status, "picked_up")
        XCTAssertFalse(b.find(order.id)!.paid)
        let first = try await f.take("/v1/orders/one/board-served")
        first.json("{}", status: 409)
        let read = try await f.take("/v1/orders/one")
        XCTAssertEqual(b.find(order.id)?.servedItemIds, ["second-line"])
        XCTAssertTrue(b.find(order.id)!.open)
        XCTAssertTrue(b.actionError?.contains(order.reference) == true)
        read.reply(order)
        let second = try await f.take("/v1/orders/one/board-served")
        second.reply(["servedItemIds": ["second-line"]])
        try await f.wait { !b.syncing(order.id) && !b.paying.contains(order.id) }
        XCTAssertEqual(b.find(order.id)?.servedItemIds, ["second-line"])
        XCTAssertFalse(b.find(order.id)!.paid)
        XCTAssertTrue(b.actionError?.contains("会計の変更は送信していません") == true)
        try await f.confirmOrder(order.id)
        XCTAssertTrue(f.requests.isEmpty)
    }

    @MainActor
    func testNewLineFromAnotherTerminalStopsHandover() async throws {
        let f = try await Fixture()
        defer { f.close() }
        let b = f.board
        let order = ticket()
        b.accept(order)
        b.toggle(order.items[0], on: order)
        try await f.take("/v1/orders/one/board-served").reply(["servedItemIds": ["one-line"]])
        let first = try await f.take("/v1/orders/one/board-advance")
        XCTAssertFalse(try XCTUnwrap(b.find(order.id)).open)
        var changed = ticket(status: "confirmed")
        changed.items.append(ticket("extra").items[0])
        first.reply(changed)
        try await f.wait { !b.syncing(order.id) }
        let latest = try XCTUnwrap(b.find(order.id))
        XCTAssertTrue(latest.open)
        XCTAssertEqual(latest.items.count, 2)
        XCTAssertEqual(latest.servedItemIds, ["one-line"])
        try await f.confirmOrder(order.id)
        XCTAssertTrue(f.requests.isEmpty)
    }

    @MainActor
    func testFailedTransitionDropsDependentMovesButKeepsChecks() async throws {
        let f = try await Fixture()
        defer { f.close() }
        let b = f.board
        var order = ticket()
        order.items.append(ticket("extra").items[0])
        b.accept(order)
        b.advance(order)
        b.advance(try XCTUnwrap(b.find(order.id)))
        b.toggle(order.items[0], on: order)
        XCTAssertEqual(b.today.first?.status, "preparing")
        try await f.take("/v1/orders/one/board-advance").json("{}", status: 409)
        let read = try await f.take("/v1/orders/one")
        XCTAssertEqual(b.today.first?.status, "placed")
        XCTAssertEqual(b.today.first?.servedItemIds, ["one-line"])
        read.reply(order)
        try await f.take("/v1/orders/one/board-served").reply(["servedItemIds": ["one-line"]])
        try await f.wait { !b.syncing(order.id) }
        XCTAssertEqual(b.today.first?.status, "placed")
        XCTAssertEqual(b.history.first?.servedItemIds, ["one-line"])
        XCTAssertNotNil(b.actionError)
        try await f.confirmOrder(order.id)
        XCTAssertTrue(f.requests.isEmpty)
    }

    @MainActor
    func testPaymentIsSentOnceAndConfirmedOnlyAfterServerSuccess() async throws {
        let f = try await Fixture()
        defer { f.close() }
        let b = f.board
        let order = ticket()
        b.accept(order)
        b.advance(order)
        b.pay(order, method: "cash")
        b.pay(order, method: "card")
        XCTAssertTrue(b.paying.contains(order.id))
        let move = try await f.take("/v1/orders/one/board-advance")
        XCTAssertTrue(f.requests.isEmpty)
        XCTAssertEqual(f.boardChanges, 0)
        move.reply(ticket(status: "confirmed"))
        let inspect = try await f.take("/v1/orders/one/counter")
        inspect.json(#"{"version":2,"total":500000000,"status":"confirmed","paymentStatus":"unpaid","items":[]}"#)
        let payment = try await f.take("/v1/orders/one/counter-payment")
        let body = payment.body
        XCTAssertEqual(body["expectedVersion"] as? Int, 2)
        XCTAssertEqual(body["method"] as? String, "cash")
        XCTAssertEqual(b.find(order.id)?.paid, false)
        XCTAssertEqual(b.history.first?.paid, false)
        try await f.wait { f.boardChanges == 1 }
        payment.json("{}")
        let poll = try await f.take("/v1/orders")
        XCTAssertEqual(b.today.first?.counterPaymentMethod, "cash")
        XCTAssertEqual(b.history.first?.paid, true)
        XCTAssertFalse(b.paying.contains(order.id))
        poll.reply(["orders": [ticket(status: "confirmed", paid: true)]])
        try await f.wait { b.updated != nil && f.boardChanges == 2 }
        XCTAssertTrue(f.requests.isEmpty)
    }

    @MainActor
    func testManualStagesAndDetailsAreImmediateAndFailedDraftCanBeRecovered() async throws {
        let f = try await Fixture()
        defer { f.close() }
        let b = f.board
        let order = ticket()
        b.accept(order)
        b.advance(order)
        let next = try XCTUnwrap(b.find(order.id))
        XCTAssertEqual(next.status, "confirmed")
        b.advance(next, back: true)
        XCTAssertEqual(b.find(order.id)?.status, "placed")
        try await f.take("/v1/orders/one/board-advance").reply(next)
        let back = try await f.take("/v1/orders/one/board-back")
        XCTAssertEqual(back.body["fromStageId"] as? String, "confirmed")
        back.reply(order)
        try await f.wait { !b.syncing(order.id) }

        let details = GuestDetails(table: "A2", note: "先に紅茶", guestCounts: [.init(gender: "other", ageBand: "30s", count: 2)])
        let body = OrderDetails(details, original: order.commonMemo ?? "")
        XCTAssertTrue(b.saveDetails(body, for: order))
        XCTAssertEqual(b.today.first?.tableNumber, "A2")
        XCTAssertEqual(b.history.first?.commonMemo, details.note)
        XCTAssertEqual(b.today.first?.guestCount, 2)
        try await f.take("/v1/orders/one/details").json("{}", status: 422)
        try await f.take("/v1/orders/one").reply(order)
        try await f.wait { !b.syncing(order.id) }
        XCTAssertEqual(b.today.first?.tableNumber, "A1")
        XCTAssertEqual(b.history.first?.commonMemo, order.commonMemo)
        XCTAssertEqual(b.draftDetails(order.id)?.note, details.note)
        XCTAssertTrue(b.saveDetails(body, for: order))
        try await f.take("/v1/orders/one/details").json(#"{"tableNumber":"A2","guestCounts":[]}"#)
        try await f.wait { !b.syncing(order.id) }
        XCTAssertNil(b.draftDetails(order.id))
        XCTAssertEqual(b.find(order.id)?.commonMemo, details.note)
        try await f.confirmOrder(order.id)
    }

    @MainActor
    func testSwitchingCompanyDiscardsQueuedMovesAndDoesNotPersistPreview() async throws {
        let f = try await Fixture()
        defer { f.close() }
        let order = ticket()
        f.board.accept(order)
        f.board.toggle(order.items[0], on: order)
        let request = try await f.take("/v1/orders/one/board-served")
        let other = try XCTUnwrap(f.session.tenants.first { $0.id == "tn_b" })
        f.session.select(other)
        request.reply(["servedItemIds": ["one-line"]])
        try await f.wait { !f.board.syncing(order.id) }
        XCTAssertEqual(f.board.today.first?.servedItemIds, [])
        XCTAssertTrue(LiveBoard(CafeClient(session: f.session, tenant: other)).today.isEmpty)
        XCTAssertNil(f.session.cache.read("today", for: f.client.tenant) as [Order]?)
        XCTAssertNil(f.board.actionError)
        XCTAssertTrue(f.requests.isEmpty)
    }

    @MainActor
    func testAvailabilityRollsBackAndKeepsTheLastTapDuringSave() async throws {
        let f = try await Fixture()
        defer { f.close() }
        let catalog = Catalog(f.client)
        let path = "/v1/menu/products/coffee/availability"
        let load = Task { await catalog.loadAvailability("coffee") }
        try await f.take(path).json(#"{"soldOut":false}"#)
        await load.value
        catalog.setSoldOut(true, for: "coffee")
        XCTAssertEqual(catalog.soldOut("coffee"), true)
        let sold = try await f.take(path)
        catalog.setSoldOut(false, for: "coffee")
        XCTAssertEqual(catalog.soldOut("coffee"), false)
        sold.json(#"{"soldOut":true}"#)
        let restore = try await f.take(path)
        XCTAssertEqual(restore.body["soldOut"] as? Bool, false)
        XCTAssertEqual(catalog.soldOut("coffee"), false)
        restore.json("{}", status: 403)
        try await f.wait { !catalog.updatingAvailability("coffee") && !catalog.loading }
        XCTAssertEqual(catalog.soldOut("coffee"), true)
        XCTAssertNotNil(catalog.availabilityErrors["coffee"])
    }

    @MainActor
    func testSelectionsAreReusedUntilMenuChanges() async throws {
        let f = try await Fixture()
        defer { f.close() }
        let catalog = Catalog(f.client)
        let path = "/v1/menu/selections/coffee"
        let load = Task { try await catalog.choices(for: "coffee") }
        try await f.take(path).reply(Selections.plain)
        _ = try await load.value
        XCTAssertEqual(catalog.cachedChoices(for: "coffee"), .plain)
        let reused = try await catalog.choices(for: "coffee")
        XCTAssertEqual(reused, .plain)
        XCTAssertTrue(f.requests.isEmpty)
        await catalog.reload()
        XCTAssertNil(catalog.cachedChoices(for: "coffee"))
        let stale = Task { try await catalog.choices(for: "coffee") }
        let old = try await f.take(path)
        await catalog.reload()
        old.reply(Selections.plain)
        do {
            _ = try await stale.value
            XCTFail("Selections from a stale menu were accepted")
        } catch CafeError.input { }
        XCTAssertNil(catalog.cachedChoices(for: "coffee"))
    }

    @MainActor
    func testSubmittingReleasesTheSheetWithDraftLockedAndNeverInventsAReceipt() async throws {
        let f = try await Fixture()
        defer { f.close() }
        let pad = OrderPad(f.client)
        pad.draft.add(CartLine(productId: "tea", name: "紅茶", unitPrice: 500))
        var started = false
        let sending = Task { await pad.submit(store: nil) { started = true } }
        let request = try await f.take("/v1/orders")
        XCTAssertTrue(started)
        XCTAssertTrue(pad.sending)
        XCTAssertTrue(pad.draft.awaitingConfirmation)
        XCTAssertNil(pad.receipt)
        let duplicate = await pad.submit(store: nil)
        XCTAssertNil(duplicate)
        request.json("{}", status: 503)
        let result = await sending.value
        XCTAssertNil(result)
        XCTAssertNil(pad.receipt)
        XCTAssertTrue(pad.draft.awaitingConfirmation)
        XCTAssertEqual(pad.draft.quantity, 1)
        XCTAssertTrue(f.requests.isEmpty)
    }
}
