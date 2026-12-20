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
    var holdSettings = false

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
            } else if transport.path == "/v1/order-board", self?.holdSettings == false {
                transport.reply(BoardSettings.defaults)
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
        var pending = order
        pending.servingUnavailable = true
        XCTAssertEqual(f.board.visible, [pending])
        read.json(#"{"orders":[]}"#)
        await poll.value
        XCTAssertEqual(f.board.visible, [pending])
    }

    @MainActor
    func testNewQRSetWaitsForPositionsAndIgnoresDuplicateCard() async throws {
        let f = try await Fixture()
        defer { f.close() }
        let checked = lunch(["included:前菜"], qrID: "qr")
        let card = ticket("qr", channel: "self", amount: 1280, items: checked.items)
        f.board.receiveNew(card)
        let first = try XCTUnwrap(f.board.find(card.id))
        XCTAssertEqual(first.items.first?.name, "ボロネーゼ")
        XCTAssertFalse(first.canCheck(first.items[0]))
        f.board.toggle(first.items[0], on: first)
        XCTAssertFalse(f.board.syncing(first.id))
        let poll = Task { await f.board.reload() }
        try await f.take("/v1/orders").reply(["orders": [checked]])
        await poll.value
        f.board.receiveNew(card)
        let current = try XCTUnwrap(f.board.find(card.id))
        XCTAssertTrue(current.canCheck(current.items[0]))
        XCTAssertEqual(current.parts(for: current.items[0]).map(\.served), [false, true, false])
        XCTAssertTrue(f.requests.isEmpty)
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

    private func lunch(_ checked: Set<String> = [], qrID: String? = nil, minute: Int = 10) -> Order {
        let line = Order.Item(itemId: qrID.map { $0 + "-line" } ?? "line", productId: "pd_pasta",
                              name: "ボロネーゼ", quantity: 1,
                              amount: 1280, variantName: nil, options: [], note: "チーズ抜き")
        var order = ticket(qrID ?? "one", channel: qrID == nil ? "staff" : "self", status: "ready",
                           amount: 1280, minute: minute, items: [line])
        let parts = [("main", "ボロネーゼ"), ("included:前菜", "前菜"), ("included:パン", "パン")]
            .map { ServingPart(id: $0.0, name: $0.1, served: checked.contains($0.0)) }
        order.servingParts = [line.itemId: parts]
        order.servedItemIds = parts.allSatisfy(\.served) ? [line.itemId] : []
        return order
    }

    private func lunchPosition(_ checked: Set<String>) -> ServingPosition {
        let order = lunch(checked)
        return ServingPosition(servedItemIds: order.servedItemIds, servingParts: order.servingParts)
    }

    @MainActor
    func testTapOnStaleBreadRowKeepsAnotherTerminalsCheck() async throws {
        let f = try await Fixture()
        defer { f.close() }
        let board = f.board
        let order = lunch(), item = order.items[0], bread = "included:パン"
        board.accept(order)
        let poll = Task { await board.reload() }
        try await f.take("/v1/orders").reply(["orders": [lunch([bread])]])
        await poll.value
        board.toggle(item, on: order, partID: bread)
        XCTAssertFalse(board.syncing(order.id))
        let fresh = try XCTUnwrap(board.find(order.id))
        XCTAssertEqual(fresh.parts(for: item).map(\.served), [false, false, true])
        board.toggle(item, on: fresh, partID: bread)
        let undo = try await f.take("/v1/orders/one/board-served")
        XCTAssertEqual(undo.body["served"] as? Bool, false)
        undo.reply(lunchPosition([]))
        try await f.confirmOrder(order.id)
        try await f.wait { f.boardChanges == 1 }
        XCTAssertEqual(board.history.first?.remainingToServe, 3)
        XCTAssertTrue(f.requests.isEmpty)
    }

    @MainActor
    func testRemoteBreadCheckSurvivesStaleTapWhileMainIsSaving() async throws {
        let f = try await Fixture()
        defer { f.close() }
        let board = f.board
        let order = lunch(), item = order.items[0], bread = "included:パン"
        board.accept(order)
        board.toggle(item, on: order, partID: "included:前菜")
        board.toggle(item, on: order, partID: "main")
        try await f.take("/v1/orders/one/board-served").reply(lunchPosition(["included:前菜", bread]))
        let main = try await f.take("/v1/orders/one/board-served")
        board.toggle(item, on: order, partID: bread)
        XCTAssertTrue(board.completing(order.id))
        let all: Set<String> = ["main", "included:前菜", bread]
        main.reply(lunchPosition(all))
        var done = lunch(all)
        done.status = "picked_up"
        try await f.take("/v1/orders/one/board-advance").reply(done)
        try await f.confirmOrder(order.id)
        XCTAssertEqual(board.history.first, done)
        XCTAssertNil(board.actionError)
        XCTAssertTrue(f.requests.isEmpty)
    }

    @MainActor
    func testDelayedBoardSettingsReadCannotReplaceSavedChecklist() async throws {
        let f = try await Fixture()
        defer { f.close() }
        f.holdSettings = true
        let read = Task { await f.board.loadSettings() }
        let stale = try await f.take("/v1/order-board")
        var saved = BoardSettings.defaults
        saved.revision = 2
        saved.servingChecklists = ["pd_pasta": ServingChecklist(includedItems: ["前菜", "パン"])]
        f.board.applySettings(saved)
        stale.reply(BoardSettings.defaults)
        await read.value
        XCTAssertEqual(f.board.settings, saved)
        XCTAssertEqual(LiveBoard(f.client).settings, saved)
    }

    @MainActor
    func testConfirmedPickupRejectsPendingUndoUntilUnpaidOrderIsReturned() async throws {
        let f = try await Fixture()
        defer { f.close() }
        let board = f.board
        let order = lunch(["main", "included:前菜"]), item = order.items[0], bread = "included:パン"
        board.accept(order)
        board.toggle(item, on: order, partID: bread)
        let all: Set<String> = ["main", "included:前菜", bread]
        try await f.take("/v1/orders/one/board-served").reply(lunchPosition(all))
        let advance = try await f.take("/v1/orders/one/board-advance")
        board.toggle(item, on: order, partID: bread)
        XCTAssertEqual(board.find(order.id)?.remainingToServe, 1)
        var done = lunch(all)
        done.status = "picked_up"
        advance.reply(done)
        try await f.confirmOrder(order.id)
        XCTAssertEqual(board.today.first, done)
        XCTAssertEqual(board.history.first, done)
        XCTAssertTrue(board.actionError?.contains("お渡し済み") == true)
        try await f.wait { f.boardChanges == 2 }
        XCTAssertTrue(f.requests.isEmpty)

        board.actionError = nil
        board.advance(done, back: true)
        let back = try await f.take("/v1/orders/one/board-back")
        board.toggle(item, on: try XCTUnwrap(board.find(order.id)), partID: bread)
        back.reply(lunch(all))
        let undo = try await f.take("/v1/orders/one/board-served")
        let body = undo.body
        XCTAssertEqual(body["partId"] as? String, bread)
        XCTAssertEqual(body["served"] as? Bool, false)
        undo.reply(lunchPosition(["main", "included:前菜"]))
        try await f.confirmOrder(order.id)
        XCTAssertEqual(board.today.first, order)
        XCTAssertNil(board.actionError)
        XCTAssertTrue(f.requests.isEmpty)
    }

    @MainActor
    func testRecoveredPickupRestoresChecksBeforeSettingsFinishLoading() async throws {
        let f = try await Fixture()
        defer { f.close() }
        let board = f.board
        let order = lunch(["main", "included:前菜"]), item = order.items[0], bread = "included:パン"
        board.accept(order)
        board.toggle(item, on: order, partID: bread)
        let all: Set<String> = ["main", "included:前菜", bread]
        try await f.take("/v1/orders/one/board-served").reply(lunchPosition(all))
        let advance = try await f.take("/v1/orders/one/board-advance")
        board.toggle(item, on: order, partID: bread)
        f.holdSettings = true
        advance.json("{}", status: 409)
        var done = lunch(all)
        done.status = "picked_up"
        try await f.take("/v1/orders/one").reply(done)
        let settings = try await f.take("/v1/order-board")
        XCTAssertEqual(board.today.first, done)
        XCTAssertEqual(board.history.first, done)
        XCTAssertTrue(board.actionError?.contains("お渡し済み") == true)
        settings.reply(BoardSettings.defaults)
        try await f.wait { !board.syncing(order.id) }
        XCTAssertTrue(f.requests.isEmpty)
    }

    @MainActor
    func testPickupWithLateAdditionKeepsOnlyTheAddedLineEditable() async throws {
        let f = try await Fixture()
        defer { f.close() }
        let board = f.board
        var order = lunch(["main", "included:前菜", "included:パン"])
        order.status = "picked_up"
        let extra = ticket("extra").items[0]
        order.items.append(extra)
        board.accept(order)
        board.toggle(order.items[0], on: order, partID: "included:パン")
        XCTAssertFalse(board.syncing(order.id))
        board.toggle(extra, on: order)
        let mark = try await f.take("/v1/orders/one/board-served")
        XCTAssertEqual(mark.body["itemId"] as? String, extra.itemId)
        mark.reply(ServingPosition(servedItemIds: ["line", extra.itemId], servingParts: order.servingParts))
        try await f.confirmOrder(order.id)
        XCTAssertEqual(board.today.first?.remainingToServe, 0)
        XCTAssertEqual(board.history.first?.lateItems, false)
        XCTAssertNil(board.actionError)
        XCTAssertTrue(f.requests.isEmpty)
    }

    @MainActor
    func testTwoSetsOnTheSameQRTableKeepSeparateChecksWhenResponsesArriveOutOfOrder() async throws {
        let f = try await Fixture()
        defer { f.close() }
        let board = f.board
        var first = lunch(["main", "included:前菜"], qrID: "first")
        var extra = lunch(qrID: "extra", minute: 15)
        board.accept(first)
        board.accept(extra)
        let bread = "included:パン"
        board.toggle(first.items[0], on: first, partID: bread)
        let pending = try await f.take("/v1/orders/first/board-served")
        XCTAssertEqual(pending.body["itemId"] as? String, "first-line")
        XCTAssertEqual(board.find(extra.id)?.remainingToServe, 3)
        board.toggle(extra.items[0], on: extra, partID: bread)
        let added = try await f.take("/v1/orders/extra/board-served")
        XCTAssertEqual(added.body["itemId"] as? String, "extra-line")
        extra.preview(ServingMark(itemId: "extra-line", partId: bread, served: true))
        added.reply(ServingPosition(servedItemIds: [], servingParts: extra.servingParts))
        try await f.confirmOrder(extra.id)
        first.preview(ServingMark(itemId: "first-line", partId: bread, served: true))
        pending.reply(ServingPosition(servedItemIds: first.servedItemIds, servingParts: first.servingParts))
        first.status = "picked_up"
        try await f.take("/v1/orders/first/board-advance").reply(first)
        try await f.confirmOrder(first.id)
        let table = try XCTUnwrap(Order.ticket(containing: extra.id, in: board.visible))
        XCTAssertEqual(table.map(\.id), ["first", "extra"])
        XCTAssertEqual(table.map(\.status), ["picked_up", "ready"])
        XCTAssertEqual(table.map(\.remainingToServe), [0, 2])
        XCTAssertEqual(table[1].parts(for: extra.items[0]).map(\.served), [false, false, true])
        XCTAssertNil(board.actionError)
        XCTAssertTrue(f.requests.isEmpty)
    }

    @MainActor
    func testChecksOnTheSameDishStayIndependentWhileAnotherPartIsSaving() async throws {
        let f = try await Fixture()
        defer { f.close() }
        let board = f.board
        let order = lunch(), item = order.items[0]
        board.accept(order)
        board.toggle(item, on: order, partID: "included:前菜")
        let first = try await f.take("/v1/orders/one/board-served")
        XCTAssertEqual(first.body["partId"] as? String, "included:前菜")
        board.toggle(item, on: order, partID: "included:パン")
        board.toggle(item, on: order, partID: "main")
        XCTAssertTrue(board.completing(order.id))
        // Undo against the projected handover before the first response arrives.
        board.toggle(item, on: order, partID: "included:パン")
        XCTAssertEqual(board.today.first?.status, "ready")
        XCTAssertEqual(board.history.first?.progress(for: item), "2/3")
        XCTAssertEqual(board.today.first?.parts(for: item).map(\.served), [true, true, false])
        board.toggle(item, on: order, partID: "included:パン")
        XCTAssertTrue(board.completing(order.id))
        XCTAssertTrue(f.requests.isEmpty)
        first.reply(lunchPosition(["included:前菜"]))
        let main = try await f.take("/v1/orders/one/board-served")
        XCTAssertEqual(main.body["partId"] as? String, "main")
        main.reply(lunchPosition(["main", "included:前菜"]))
        let bread = try await f.take("/v1/orders/one/board-served")
        let body = bread.body
        XCTAssertEqual(body["partId"] as? String, "included:パン")
        XCTAssertEqual(body["served"] as? Bool, true)
        XCTAssertTrue(f.requests.isEmpty)
        XCTAssertEqual(board.today.first?.progress(for: item), "3/3")
        let all: Set<String> = ["main", "included:前菜", "included:パン"]
        bread.reply(lunchPosition(all))
        let handover = try await f.take("/v1/orders/one/board-advance")
        XCTAssertEqual(handover.body["fromStageId"] as? String, "ready")
        var done = lunch(all)
        done.status = "picked_up"
        handover.reply(done)
        try await f.wait { !board.syncing(order.id) }
        XCTAssertEqual(board.find(order.id)?.status, "picked_up")
        XCTAssertEqual(board.history.first?.servedItemIds, [item.itemId])
        XCTAssertNil(board.actionError)
        try await f.confirmOrder(order.id)
    }

    @MainActor
    func testFailedSideDoesNotRemoveTheNextTapOnThatDish() async throws {
        let f = try await Fixture()
        defer { f.close() }
        let board = f.board
        let order = lunch(["main"]), item = order.items[0]
        board.accept(order)
        board.toggle(item, on: order, partID: "included:前菜")
        let first = try await f.take("/v1/orders/one/board-served")
        board.toggle(item, on: order, partID: "included:パン")
        first.json("{}", status: 409)
        try await f.take("/v1/orders/one").reply(order)
        let bread = try await f.take("/v1/orders/one/board-served")
        XCTAssertEqual(bread.body["partId"] as? String, "included:パン")
        bread.reply(lunchPosition(["main", "included:パン"]))
        try await f.wait { !board.syncing(order.id) }
        XCTAssertNotNil(board.actionError)
        XCTAssertEqual(board.today.first?.status, "ready")
        XCTAssertEqual(board.today.first?.parts(for: item).map(\.served), [true, false, true])
        try await f.confirmOrder(order.id)
        XCTAssertTrue(f.requests.isEmpty)
    }

    @MainActor
    func testCachedSingleFromAnOlderAppWaitsForTheFirstBoardRead() async throws {
        let f = try await Fixture()
        defer { f.close() }
        var legacy = lunch()
        legacy.servingParts = nil
        for key in ["today", "history"] {
            f.session.cache.write([legacy], key: key, for: f.client.tenant)
        }
        let board = LiveBoard(f.client)
        let item = legacy.items[0]
        XCTAssertFalse(try XCTUnwrap(board.today.first).canCheck(item))
        XCTAssertFalse(try XCTUnwrap(board.history.first).canCheck(item))
        board.toggle(item, on: legacy)
        XCTAssertFalse(board.syncing(legacy.id))
        let poll = Task { await board.reload() }
        try await f.take("/v1/orders").reply(["orders": [lunch(["included:前菜"])]])
        await poll.value
        let fresh = try XCTUnwrap(board.today.first)
        XCTAssertTrue(fresh.canCheck(item))
        XCTAssertEqual(fresh.progress(for: item), "1/3")
        XCTAssertEqual(fresh.remainingToServe, 2)
    }

    @MainActor
    func testCheckoutAndOlderSingleRowNeverMarkNewSidesAsServed() async throws {
        let f = try await Fixture()
        defer { f.close() }
        let board = f.board
        var order = lunch()
        order.servingParts = nil
        let item = order.items[0]
        board.accept(order, awaitingPositions: true)
        let waiting = try XCTUnwrap(board.today.first)
        XCTAssertFalse(waiting.canCheck(item))
        board.toggle(item, on: order)
        XCTAssertFalse(board.syncing(order.id))
        let poll = Task { await board.reload() }
        order.servingParts = [:]
        try await f.take("/v1/orders").reply(["orders": [order]])
        await poll.value
        board.toggle(item, on: order)
        let main = try await f.take("/v1/orders/one/board-served")
        XCTAssertEqual(main.body["partId"] as? String, "main")
        main.reply(lunchPosition(["main"]))
        try await f.wait { !board.syncing(order.id) }
        XCTAssertEqual(board.today.first?.status, "ready")
        XCTAssertEqual(board.history.first?.remainingToServe, 2)
        XCTAssertNil(board.actionError)
        try await f.confirmOrder(order.id)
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
