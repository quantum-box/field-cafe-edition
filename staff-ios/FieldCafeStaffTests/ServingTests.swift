import XCTest
@testable import FieldCafeStaff

final class ServingTests: XCTestCase {
    private func pasta() throws -> Order {
        try decode(Data(#"""
        {"orderId":"ord_7","orderNumber":"007","status":"ready","paymentStatus":"unpaid",
        "totalAmount":2560,"placedAt":"2026-12-20T12:00:00+09:00","servedItemIds":[],
        "items":[{"itemId":"oi_1","productId":"pd_pasta","name":"ボロネーゼ","variantName":"大盛",
                  "quantity":2,"amount":2560,"options":["パン","硬め"],"note":"チーズ抜き"}],
        "servingParts":{"oi_1":[{"id":"main","name":"ボロネーゼ","served":false},
                             {"id":"included:前菜","name":"前菜","served":false},
                             {"id":"oio_1","name":"パン","served":false}]}}
        """#.utf8))
    }

    func testEachPartCanBeCheckedAndUndoneWithoutChangingTheOrder() throws {
        var order = try pasta()
        let item = try XCTUnwrap(order.items.first)
        XCTAssertNil(order.nextMark(for: item, partID: nil))
        XCTAssertNil(order.nextMark(for: item, partID: "removed"))
        XCTAssertEqual(order.parts(for: item).map { $0.title(for: item) },
                       ["ボロネーゼ（大盛） × 2", "前菜 × 2", "パン × 2"])
        XCTAssertEqual(order.remainingOptions(for: item), ["硬め"])
        let starter = try XCTUnwrap(order.nextMark(for: item, partID: "included:前菜"))
        XCTAssertEqual(try jsonObject(starter)["partId"] as? String, "included:前菜")
        order.preview(starter)
        order.preview(starter)
        XCTAssertEqual(order.progress(for: item), "1/3")
        XCTAssertEqual(order.remainingToServe, 2)
        order.preview(try XCTUnwrap(order.nextMark(for: item, partID: "main")))
        XCTAssertFalse(order.allServed)
        XCTAssertEqual(order.servedItemIds, [])
        order.preview(try XCTUnwrap(order.nextMark(for: item, partID: "oio_1")))
        XCTAssertTrue(order.allServed)
        XCTAssertEqual(order.servedItemIds, ["oi_1"])
        XCTAssertEqual(order.remainingToServe, 0)
        order.preview(try XCTUnwrap(order.nextMark(for: item, partID: "included:前菜")))
        XCTAssertFalse(order.allServed)
        XCTAssertEqual(order.parts(for: item).map(\.served), [true, false, true])
        XCTAssertEqual(order.progress(for: item), "2/3")
        XCTAssertEqual(order.totalAmount, 2560)
        XCTAssertEqual(order.items, [item])
        XCTAssertEqual(order.commonMemo, "チーズ抜き")
    }

    func testHandoverAlsoCountsTheSeparateDrink() throws {
        let original = try pasta()
        let drink = ticket().items[0]
        var payload = try jsonObject(original)
        payload["items"] = try [jsonObject(original.items[0]), jsonObject(drink)]
        var order: Order = try decode(JSONSerialization.data(withJSONObject: payload))
        XCTAssertEqual(order.remainingToServe, 4)
        for part in order.parts(for: order.items[0]) {
            order.preview(try XCTUnwrap(order.nextMark(for: order.items[0], partID: part.id)))
        }
        XCTAssertEqual(order.remainingToServe, 1)
        XCTAssertFalse(order.allServed)
        order.preview(try XCTUnwrap(order.nextMark(for: drink, partID: nil)))
        XCTAssertEqual(order.remainingToServe, 0)
        XCTAssertTrue(order.allServed)
    }

    func testMissingStateAndAlreadyHandedOverAreReadOnly() throws {
        var order = try pasta()
        let item = order.items[0]
        order.servedItemIds = [item.itemId]
        XCTAssertFalse(order.allServed)
        order.servingUnavailable = true
        XCTAssertNil(order.nextMark(for: item, partID: "main"))
        order.servingUnavailable = false
        order.status = "picked_up"
        XCTAssertTrue(order.lateItems)
        for part in order.parts(for: item) {
            order.preview(try XCTUnwrap(order.nextMark(for: item, partID: part.id)))
        }
        XCTAssertTrue(order.allServed)
        XCTAssertFalse(order.lateItems)
        XCTAssertNil(order.nextMark(for: item, partID: "main"))
        order.status = "cancelled"
        XCTAssertFalse(order.canCheck(item))
    }

    func testSingleItemsAndOlderSettingsRemainCompatible() throws {
        var order = ticket()
        let item = order.items[0]
        let mark = try XCTUnwrap(order.nextMark(for: item, partID: nil))
        XCTAssertEqual(Set(try jsonObject(mark).keys), ["itemId", "served"])
        order.preview(mark)
        XCTAssertTrue(order.allServed)
        XCTAssertNil(order.progress(for: item))
        XCTAssertNil(order.remainingToServe)
        order.servingParts = [:]
        let main = try XCTUnwrap(order.nextMark(for: item, partID: nil))
        XCTAssertEqual(main.partId, "main")
        order.preview(main)
        XCTAssertFalse(order.allServed)
        XCTAssertNil(try jsonObject(BoardSettings.defaults.validated())["servingChecklists"])
        let legacy: ServingPosition = try decode(Data(#"{"servedItemIds":["oi_1"]}"#.utf8))
        XCTAssertNil(legacy.servingParts)
    }

    func testSettingOneMenuKeepsTheOthers() throws {
        var settings = BoardSettings.defaults
        let drink = ServingChecklist(checkOptions: true)
        settings.servingChecklists = ["pd_drink": drink]
        try settings.setServing(ServingChecklist(includedItems: [" 前菜 ", "パン"]), for: "pd_pasta")
        XCTAssertEqual(settings.servingChecklists, ["pd_drink": drink,
                                                    "pd_pasta": ServingChecklist(includedItems: ["前菜", "パン"])])
        XCTAssertThrowsError(try settings.setServing(ServingChecklist(includedItems: [" "]), for: "pd_pasta"))
        XCTAssertEqual(settings.servingChecklists?["pd_pasta"]?.includedItems, ["前菜", "パン"])
        try settings.setServing(ServingChecklist(), for: "pd_pasta")
        XCTAssertEqual(settings.servingChecklists, ["pd_drink": drink])
    }

    func testMenuItemUsesTheOrderLineID() throws {
        func item(_ json: String) throws -> MenuItem { try decode(Data(json.utf8)) }
        let base = #""name":"料理","price":700,"published":true,"orderable":true"#
        XCTAssertEqual(try item(#"{"id":"prod_1","storefrontProductId":"pd_2",\#(base)}"#).servingProductID, "pd_2")
        XCTAssertNil(try item(#"{"id":"prod_1",\#(base)}"#).servingProductID)
    }

    func testChecklistsUseStorefrontIDsAndValidateBeforeSaving() throws {
        func menuItem(_ id: String, soldAs: String? = nil) -> Product {
            Product(id: id, name: "料理", price: 700, orderable: true, category: "ランチ",
                    soldAs: soldAs, photo: nil, search: MenuSearch("料理"))
        }
        XCTAssertEqual(menuItem("prod_1", soldAs: "pd_2").servingProductID, "pd_2")
        XCTAssertEqual(menuItem("pd_2").servingProductID, "pd_2")
        XCTAssertNil(menuItem("prod_1").servingProductID)
        var settings = BoardSettings.defaults
        settings.revision = 9
        settings.servingChecklists = ["pd_2": ServingChecklist(includedItems: [" 前菜 ", "パン"]),
                                      "pd_3": ServingChecklist(checkOptions: true)]
        let update = try settings.validated()
        XCTAssertEqual(update.servingChecklists?["pd_2"]?.includedItems, ["前菜", "パン"])
        XCTAssertEqual(update.servingChecklists?["pd_3"]?.checkOptions, true)
        XCTAssertEqual(update.expectedRevision, 9)
        for names in [[], [" "], ["パン", " パン"], ["前\n菜"], [String(repeating: "あ", count: 41)],
                      (1...21).map(String.init)] {
            settings.servingChecklists?["pd_2"] = ServingChecklist(includedItems: names)
            XCTAssertThrowsError(try settings.validated())
        }
    }
}
