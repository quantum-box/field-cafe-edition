import XCTest
@testable import FieldCafeStaff

func ticket(_ id: String = "one", table: String = "A1", channel: String = "staff", store: String = "shop",
            status: String = "placed", paid: Bool = false, amount: Int = 500, minute: Int = 10,
            items: [Order.Item]? = nil) -> Order {
    let line = Order.Item(itemId: id + "-line", productId: "tea", name: "紅茶", quantity: 1, amount: amount,
                          variantName: nil, options: [], note: "先に提供")
    return Order(orderId: id, orderNumber: "007", status: status, paymentStatus: paid ? "paid" : "unpaid",
                 channel: channel, tableNumber: table, customerName: nil, storeId: store, totalAmount: amount,
                 discountAmount: nil, placedAt: "2026-12-18T11:\(minute):00.000Z", items: items ?? [line], servedItemIds: [])
}

final class BoardTests: XCTestCase {
    private func counter(paid: Bool = false, status: String = "placed") -> Counter {
        Counter(version: 5, total: 500_000_000, subtotal: 600_000_000, discount: 100_000_000,
                manualDiscount: 100_000_000, storeId: "shop", status: status, paymentStatus: paid ? "paid" : "unpaid",
                items: [.init(itemId: "one-line", name: "紅茶", quantity: 1)])
    }

    func testOnlyUnpaidSelfOrdersAtSameStoreAndTableAreGrouped() throws {
        let all = [ticket("qr2", channel: "self", minute: 15), ticket("qr1", channel: "self"),
                   ticket("new"), ticket("staff"), ticket("closed", channel: "self", paid: true),
                   ticket("other", channel: "self", store: "elsewhere"), ticket("cancel", status: "cancelled")]
        let tickets = Order.tickets(all)
        XCTAssertEqual(tickets.count, 5)
        XCTAssertEqual(tickets.first?.map(\.id), ["qr1", "qr2"])
        XCTAssertEqual(tickets.last?.first?.id, "closed")
        let shop = Store(id: "shop", name: "本店")
        XCTAssertFalse(all[5].visible(in: shop))
        XCTAssertTrue(all[5].visible(in: nil))
        XCTAssertEqual(Store.current(in: [shop], selection: nil), shop)
        XCTAssertNil(Store.current(in: [shop, .init(id: "b", name: "分店")], selection: "missing"))
    }

    func testRailDetailFollowsSelectedTicketEvenWhenPayingSplitsIt() {
        let first = ticket("qr1", channel: "self")
        var extra = ticket("qr2", channel: "self", minute: 15)
        let staff = ticket("separate")
        XCTAssertEqual(Order.ticket(containing: extra.id, in: [extra, first, staff]), [first, extra])
        extra.paymentStatus = "paid"
        extra.counterPaymentMethod = "card"
        XCTAssertEqual(Order.ticket(containing: first.id, in: [first, extra, staff]), [first])
        XCTAssertEqual(Order.ticket(containing: extra.id, in: [first, extra, staff]), [extra])
        XCTAssertNil(Order.ticket(containing: extra.id, in: [first, staff]))
        XCTAssertEqual(extra.paymentLabel, "会計済み（クレジット）")
    }

    func testHistorySearchAndDayHeadingInJapan() throws {
        let order = ticket(amount: 1250)
        XCTAssertEqual(Japan.dayLabel(try XCTUnwrap(Japan.date("2026-12-19T15:01:00Z"))), "2026年12月20日（日）")
        for term in ["¥1,250", "1250", "2026/12/18", "20:10", "受付済み", "未会計", "紅茶", "#007"] {
            XCTAssertTrue(order.matchesHistory(term, settings: .defaults), term)
        }
        XCTAssertFalse(order.matchesHistory("one-line", settings: .defaults))
    }

    func testRailMemoIncludesNotesOutsideThePreviewWithoutChangingTheSharedMemo() {
        func order(_ notes: [String?]) -> Order {
            ticket(items: notes.enumerated().map { index, note in
                Order.Item(itemId: String(index), productId: "tea", name: "紅茶", quantity: 1,
                           amount: 400, variantName: nil, options: [], note: note)
            })
        }
        XCTAssertNil(order([nil, "  "]).railMemo)
        XCTAssertEqual(order(["先に提供", "先に提供"]).railMemo, "先に提供")
        let amended = order(["先に提供", nil])
        XCTAssertEqual(amended.railMemo, "先に提供")
        XCTAssertNil(amended.commonMemo)
        XCTAssertEqual(order([nil, nil, nil, nil, " 氷なし "]).railMemo, "氷なし")
        XCTAssertEqual(order(["氷なし", nil, "砂糖なし"]).railMemo, "氷なし ほか")
    }

    func testStageRevisionAndLateItems() throws {
        var settings = BoardSettings.defaults
        settings.revision = 3
        settings.stages.insert(.init(id: "drinks", label: "ドリンク準備", status: "preparing"), at: 3)
        let update = try settings.validated()
        XCTAssertEqual(update.expectedRevision, 3)
        var order = ticket(status: "preparing")
        order.boardStageId = "drinks"
        XCTAssertEqual(settings.step(for: order, back: false)?.status, "ready")
        XCTAssertEqual(settings.step(for: order, back: true)?.id, "preparing")
        var late = ticket(status: "picked_up", paid: true)
        XCTAssertTrue(late.open)
        XCTAssertTrue(late.lateItems)
        XCTAssertNil(settings.step(for: late, back: true))
        late.servedItemIds = late.items.map(\.itemId)
        XCTAssertFalse(late.open)
        XCTAssertTrue(late.allServed)
        settings.stages.swapAt(1, 4)
        XCTAssertThrowsError(try settings.validated())
    }

    func testNotificationsDoNotRepeatForFirstLoadOrReordering() {
        let first = ticket()
        var seen = OrderNotifications()
        XCTAssertFalse(seen.update([first]))
        XCTAssertTrue(seen.update([first, ticket("new")]))
        XCTAssertFalse(seen.update([ticket("new"), first]))
        XCTAssertFalse(seen.update([first, ticket("cancel", status: "cancelled")]))
        XCTAssertTrue(seen.update([ticket("late", status: "picked_up")]))
        XCTAssertFalse(seen.update([ticket("late", status: "picked_up")]))
    }

    func testPaymentProtectsAgainstChangedAmountAndState() throws {
        let receipt = try counter().payment(for: ticket(), method: "cash")
        XCTAssertEqual(receipt.expectedVersion, 5)
        XCTAssertEqual(receipt.amount, 500_000_000)
        XCTAssertThrowsError(try counter().payment(for: ticket(amount: 600), method: "card"))
        XCTAssertThrowsError(try counter(paid: true).payment(for: ticket(), method: "qr"))
        XCTAssertThrowsError(try counter().payment(for: ticket(), method: nil))
        let reversal = try counter(paid: true).payment(for: ticket(paid: true), method: nil)
        XCTAssertEqual(reversal.amount, 0)
        XCTAssertNil(reversal.method)
    }

    func testDiscountUsesYenOrPercentAndCanRemoveJustManualDiscount() throws {
        let amount = try Discount(counter: counter(), text: "１００円", percent: false, reason: "常連割")
        XCTAssertEqual(amount.discountYen, 100)
        XCTAssertNil(amount.discountPercent)
        XCTAssertEqual(try Discount(counter: counter(), text: "20％", percent: true, reason: "").discountPercent, 20)
        let clear = try jsonObject(Discount(counter: counter(), text: nil, percent: true, reason: "解除"))
        XCTAssertEqual(Set(clear.keys), ["requestKey", "reason", "expectedVersion"])
        XCTAssertThrowsError(try Discount(counter: counter(), text: "601", percent: false, reason: ""))
        XCTAssertThrowsError(try Discount(counter: counter(), text: "101", percent: true, reason: ""))
        XCTAssertThrowsError(try Discount(counter: counter(paid: true), text: "10", percent: true, reason: ""))
    }

    func testAmendmentValidatesVersionedLinesAndReusesRequestKey() throws {
        let current = counter()
        var edited = current.items
        edited[0].quantity = 2
        let correction = try Amendment(counter: current, edited: edited, added: [])
        let first = try jsonObject(correction)
        let retry = try jsonObject(correction)
        XCTAssertEqual(first["requestKey"] as? String, retry["requestKey"] as? String)
        XCTAssertEqual(correction.expectedVersion, 5)
        XCTAssertThrowsError(try Amendment(counter: current, edited: [], added: []))
        edited[0].quantity = 0
        XCTAssertThrowsError(try Amendment(counter: current, edited: edited, added: []))
        XCTAssertThrowsError(try Amendment(counter: counter(status: "picked_up"), edited: edited, added: []))
        XCTAssertThrowsError(try Amendment(counter: counter(paid: true), edited: edited, added: []))
    }
}
