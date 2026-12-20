import XCTest
@testable import FieldCafeStaff

final class DiscountTests: XCTestCase {
    private let latte = CartLine(productId: "latte", name: "ラテ", unitPrice: 551, quantity: 2, variantId: "large")
    private let tea = CartLine(productId: "tea", name: "紅茶", unitPrice: 400)
    private let rule = DiscountRule(id: "d", revision: 3, name: "ドリンク割", scope: .category, targets: ["drink"],
                                    excludedProducts: ["tea"], minimumYen: 600, kind: .percent, value: 15)

    private func catalog(_ rule: DiscountRule) -> DiscountCatalog {
        DiscountCatalog(storeId: "shop", rules: [rule], products: [
            .init(id: "master", name: "ラテ", storefrontId: "latte", categoryId: "drink"),
            .init(id: "tea", name: "紅茶", categoryId: "drink")
        ], categories: [.init(id: "drink", name: "ドリンク")], variants: [.init(id: "large", name: "大")])
    }

    func testScopesAndEligibleMinimum() {
        let list = catalog(rule)
        let quote = list.quote(rule, lines: [latte, tea])
        XCTAssertEqual(quote.eligible, 1102)
        XCTAssertEqual(list.eligibleProducts(for: rule).map(\.id), ["master"])
        XCTAssertEqual(quote.amount, 165)
        var draft = OrderDraft(lines: [latte, tea], discount: .init(store: "shop", id: "d", revision: 3))
        draft.change(latte.id, by: -1)
        XCTAssertNil(list.applied(to: draft))
        var fixed = DiscountRule(name: "特典", value: 2000)
        XCTAssertEqual(list.quote(fixed, lines: draft.lines).amount, 951)
        fixed.scope = .product
        XCTAssertFalse(fixed.valid)
        fixed.targets = ["master"]
        XCTAssertEqual(list.quote(fixed, lines: draft.lines).amount, 551)
        fixed.excludedProducts = ["master"]
        XCTAssertFalse(fixed.valid)
        fixed.scope = .variant
        fixed.targets = ["large"]
        XCTAssertEqual(list.quote(fixed, lines: draft.lines).amount, 0)
        fixed.excludedProducts = []
        XCTAssertEqual(list.quote(fixed, lines: draft.lines).amount, 551)
        fixed.kind = .percent
        XCTAssertFalse(fixed.valid)
    }

    func testSelectionRestoredOnlyForCurrentVersionAndStore() throws {
        var draft = OrderDraft(lines: [latte, tea])
        XCTAssertNil(try jsonObject(PlaceOrder(draft, store: "shop"))["counterDiscount"])
        draft.discount = .init(store: "shop", id: "d", revision: 3)
        let restored = try JSONDecoder().decode(OrderDraft.self, from: JSONEncoder().encode(draft))
        let quote = try XCTUnwrap(catalog(rule).applied(to: restored))
        let order = try jsonObject(PlaceOrder(restored, store: "shop", discount: quote))
        let claim = try XCTUnwrap(order["counterDiscount"] as? [String: Any])
        XCTAssertEqual(claim["requestKey"] as? String, draft.discount?.requestKey)
        XCTAssertEqual(claim["subtotalYen"] as? Int, 1502)
        XCTAssertEqual(claim["discountYen"] as? Int, 165)
        XCTAssertEqual(claim["revision"] as? Int, 3)
        XCTAssertEqual((order["items"] as? [Any])?.count, 2)
        var updated = rule
        updated.revision += 1
        XCTAssertNil(catalog(updated).applied(to: draft))
        updated = rule
        updated.active = false
        XCTAssertNil(catalog(updated).applied(to: draft))
        draft.discount = .init(store: "other", id: "d", revision: 3)
        XCTAssertNil(catalog(rule).applied(to: draft))
    }

    func testReviewAndManualDiscountGuard() throws {
        let data = Data(#"{"version":2,"total":551000000,"discount":0,"status":"accepted","paymentStatus":"unpaid","items":[]}"#.utf8)
        var counter = try JSONDecoder().decode(Counter.self, from: data)
        XCTAssertTrue(try Amendment.Review().preview)
        let review = try Amendment.Review(confirmed: counter)
        XCTAssertFalse(review.preview)
        XCTAssertEqual(review.totalYen, 551)
        XCTAssertEqual(review.discountYen, 0)
        counter.registeredDiscount = .init(rule: .init(name: "特典"))
        XCTAssertThrowsError(try Discount(counter: counter, text: "100", percent: false, reason: ""))
    }
}
