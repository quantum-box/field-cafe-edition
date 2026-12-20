import XCTest
@testable import FieldCafeStaff

func jsonObject(_ value: some Encodable) throws -> [String: Any] {
    try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(value)) as? [String: Any])
}

final class OrderingTests: XCTestCase {
    private let product = Product(id: "coffee", name: "珈琲", price: 480, orderable: true, category: "飲み物",
                                  soldAs: nil, photo: nil, search: MenuSearch("珈琲"))
    private let size = Selections.Choice(id: "large", name: "大", priceDelta: 120)
    private let ice = Selections.Choice(id: "ice", name: "ICE", priceDelta: 0)
    private let hot = Selections.Choice(id: "hot", name: "HOT", priceDelta: 0)
    private let reuse = Selections.Choice(id: "reuse", name: "マイボトル", priceDelta: -30)
    private let milk = Selections.Choice(id: "milk", name: "ミルク", priceDelta: 20)

    func testJapaneseTextAndPriceEntry() {
        XCTAssertTrue(MenuSearch("抹茶 Latte").matches("まっちゃＬ"))
        XCTAssertTrue(product.search.matches("ｺｰﾋｰ"))
        XCTAssertEqual(MenuSearch.fold("ＩＣＥ・ラテ"), "iceらて")
        XCTAssertEqual(MenuSearch.fold("アイス　カフェ・ラテ"), MenuSearch.fold("あいすかふえらて"))
        XCTAssertFalse(product.search.matches("紅茶"))
        XCTAssertEqual(wholeYen("￥１，２００ 円"), 1200)
        XCTAssertEqual(wholeYen("− ５０", signed: true), -50)
        XCTAssertNil(wholeYen("-50"))
        XCTAssertNil(wholeYen("1.5"))
        XCTAssertNil(wholeYen(String(Int.max)))
        XCTAssertNil(wholeYen("円"))
    }

    func testMenuFallbackAndExplicitSectionOrder() throws {
        let menu: StaffMenu = try decode(Data(#"""
        {"categories":[{"id":"drinks","name":"飲み物"}],"items":[
        {"id":"a","name":"珈琲","categoryId":"drinks","price":500,"orderable":true},
        {"id":"b","name":"パン","price":250,"orderable":false},
        {"id":"c","name":"プリン","price":450,"orderable":true}]}
        """#.utf8))
        let pastry: MenuItem = try decode(Data(#"{"id":"d","storefrontProductId":"c","name":"プリン","price":450,"category":"甘味","orderable":true,"published":true}"#.utf8))
        let items = menu.products(fallback: [pastry])
        XCTAssertEqual(items.map(\.category), ["飲み物", "その他", "甘味"])
        XCTAssertEqual(groupedMenu(items, order: ["その他", "甘味", "甘味"], key: \.category).map(\.id), ["甘味", "飲み物", "その他"])
        XCTAssertNil(Selections.plain.line(for: items[1], selected: [:]))
    }

    func testSelectionValidationAndStableCartIdentity() throws {
        let temp = Selections.Group(id: "temp", name: "温度", selectionType: "single", required: true,
                                    minSelect: 0, maxSelect: 1, options: [hot, ice])
        let extras = Selections.Group(id: "extras", name: "追加", selectionType: "multiple", required: false,
                                      minSelect: 0, maxSelect: 2, options: [milk, reuse, ice])
        let menu = Selections(variants: [size], optionGroups: [extras, temp])
        XCTAssertNil(menu.line(for: product, selected: ["temp": ["hot"]]))
        XCTAssertNil(menu.line(for: product, selected: ["": ["large"]]))
        XCTAssertEqual(temp.toggling(hot, in: ["hot"]), ["hot"])
        XCTAssertEqual(temp.toggling(hot, in: ["ice"]), ["hot"])
        XCTAssertEqual(extras.toggling(ice, in: ["milk", "reuse"]), ["milk", "reuse"])
        let selected: [String: Set<String>] = ["": ["large"], "temp": ["hot"], "extras": ["reuse", "milk"]]
        let hotCup = try XCTUnwrap(menu.line(for: product, selected: selected))
        XCTAssertEqual(hotCup.unitPrice, 590)
        XCTAssertEqual(hotCup.variantId, "large")
        XCTAssertEqual(hotCup.optionIds, ["hot", "milk", "reuse"])
        let icedCup = try XCTUnwrap(menu.line(for: product, selected: ["": ["large"], "temp": ["ice"]]))
        var cart = OrderDraft()
        cart.add(hotCup)
        cart.add(hotCup)
        cart.add(icedCup)
        XCTAssertEqual(cart.quantity, 3)
        XCTAssertEqual(cart.lines.count, 2)
        XCTAssertEqual(cart.total, 1780)
        XCTAssertEqual(RecommendationRequest(products: [product], draft: cart).cart.first?.quantity, 3)
        cart.change(hotCup.id, by: 100)
        XCTAssertEqual(cart.lines.first?.quantity, 99)
        cart.change(icedCup.id, by: -1)
        XCTAssertEqual(cart.lines.count, 1)
    }

    func testRecommendationKeyIncludesEmptyCartAndIgnoresCountsAndVariants() {
        var cart = OrderDraft()
        let start = RecommendationKey(cart)
        XCTAssertNotEqual(start, RecommendationKey(OrderDraft(date: "2000-01-01")))
        let line = CartLine(productId: "p", name: "紅茶", unitPrice: 480)
        cart.add(line)
        let tea = RecommendationKey(cart)
        XCTAssertNotEqual(start, tea)
        cart.add(line)
        var other = line
        other.variantId = "large"
        cart.add(other)
        XCTAssertEqual(tea, RecommendationKey(cart))
        cart.details.change(gender: "male", age: "20s", by: 1)
        XCTAssertNotEqual(tea, RecommendationKey(cart))
    }

    func testPayloadUsesServerPricingAndGuestLimits() throws {
        var draft = OrderDraft()
        draft.add(CartLine(productId: "p", name: "紅茶", unitPrice: 480))
        let pickup = try jsonObject(PlaceOrder(draft, store: nil))
        XCTAssertNil(pickup["tableNumber"])
        XCTAssertEqual(pickup["fulfillmentMethod"] as? String, "pickup")
        draft.details.change(gender: "female", age: "30s", by: 99)
        draft.details.change(gender: "male", age: "30s", by: 1)
        XCTAssertEqual(draft.details.count, 99)
        draft.details.change(gender: "female", age: "30s", by: -98)
        draft.details.table = " A2 "
        draft.details.note = " 先に提供 "
        let order = PlaceOrder(draft, store: "shop")
        XCTAssertEqual(order.tableNumber, "A2")
        XCTAssertEqual(order.fulfillmentMethod, "dine_in")
        XCTAssertEqual(order.guestCounts?.first?.count, 1)
        let line = try jsonObject(XCTUnwrap(order.items.first))
        XCTAssertEqual(line["note"] as? String, "先に提供")
        XCTAssertEqual(Set(line.keys), ["note", "productId", "quantity"])
        draft.details.note = String(repeating: "あ", count: 201)
        XCTAssertFalse(draft.details.valid)
    }
}
