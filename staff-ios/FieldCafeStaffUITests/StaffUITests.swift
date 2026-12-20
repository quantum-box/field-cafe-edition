import XCTest

final class StaffUITests: XCTestCase {
    @MainActor
    private func launch(_ arguments: [String] = []) -> XCUIApplication {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["--staff-ui-testing", "-AppleLanguages", "(ja)", "-AppleLocale", "ja_JP"] + arguments
        app.launch()
        tap(app.buttons["デモで試す"])
        tap(app.buttons["テストカフェ"])
        return app
    }

    @MainActor
    private func tap(_ target: XCUIElement, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertTrue(target.exists || target.waitForExistence(timeout: 25), "操作対象が見つかりません", file: file, line: line)
        if !target.isEnabled || !target.isHittable {
            let ready = XCTNSPredicateExpectation(predicate: NSPredicate(format: "enabled == true AND hittable == true"), object: target)
            XCTAssertEqual(XCTWaiter.wait(for: [ready], timeout: 15), .completed, file: file, line: line)
        }
        target.tap()
    }

    @MainActor
    private func button(_ app: XCUIApplication, starting text: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", text)).firstMatch
    }

    @MainActor
    private func capture(_ app: XCUIApplication, _ name: String) {
        let image = XCTAttachment(screenshot: app.screenshot())
        image.name = name
        image.lifetime = .keepAlways
        add(image)
    }

    @MainActor
    private func submitOrder() -> XCUIApplication {
        let app = launch()
        let latte = button(app, starting: "カフェラテ")
        XCTAssertTrue(latte.waitForExistence(timeout: 8))
        capture(app, "注文入力")
        tap(latte)
        let required = app.buttons["必須項目を選んでください"]
        XCTAssertTrue(required.waitForExistence(timeout: 5))
        XCTAssertFalse(required.isEnabled)
        tap(button(app, starting: "L"))
        tap(button(app, starting: "HOT"))
        tap(app.buttons["¥550 で追加"])
        tap(app.buttons["注文を確認"])
        let submit = button(app, starting: "注文を送信")
        XCTAssertTrue(submit.waitForExistence(timeout: 8))
        capture(app, "注文の確認")
        tap(submit)
        XCTAssertTrue(app.staticTexts["注文 #007 を受け付けました。"].waitForExistence(timeout: 8))
        tap(app.buttons["注文ボード"])
        XCTAssertTrue(app.buttons["会計"].waitForExistence(timeout: 10))
        capture(app, "注文ボード")
        return app
    }

    @MainActor
    func testRegisteredDiscountRecalculatesWithQuantity() {
        let app = launch()
        tap(button(app, starting: "紅茶、"))
        tap(app.buttons["割引"])
        let discount = app.buttons["discount.d"]
        XCTAssertTrue(discount.waitForExistence(timeout: 8))
        XCTAssertFalse(discount.isEnabled)
        tap(app.buttons["すべて"])
        tap(button(app, starting: "紅茶、"))
        tap(app.buttons["割引"])
        tap(discount)
        tap(app.buttons["注文を確認"])
        XCTAssertTrue(app.buttons["注文を送信　¥720"].waitForExistence(timeout: 8))
        capture(app, "登録割引")
        tap(app.buttons["紅茶を減らす"])
        XCTAssertTrue(app.buttons["注文を送信　¥400"].waitForExistence(timeout: 8))
        XCTAssertFalse(app.buttons["割引を外す"].exists)
    }

    @MainActor
    func testCheckoutDiscountPaymentAndHistory() {
        let app = submitOrder()
        tap(app.buttons["値引き"])
        let amount = app.textFields["値引き額"]
        tap(amount)
        if UIDevice.current.userInterfaceIdiom == .pad {
            // XCUI switches keyboards while typing. Finish editing before tapping a button on the moving sheet.
            amount.typeText("50\n")
            let hidden = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"),
                                                   object: app.keyboards.firstMatch)
            XCTAssertEqual(XCTWaiter.wait(for: [hidden], timeout: 8), .completed)
        } else {
            amount.typeText("50")
        }
        XCTAssertEqual(amount.value as? String, "50")
        tap(app.buttons["適用"])
        XCTAssertTrue(app.staticTexts["小計 ¥550 − 値引き ¥50"].waitForExistence(timeout: 10))
        tap(app.buttons["会計"])
        tap(app.buttons["現金"])
        XCTAssertTrue(app.buttons["会計を取り消す"].waitForExistence(timeout: 10))
        capture(app, "現金会計")
        tap(app.buttons["注文履歴"])
        tap(app.buttons["history.order"].firstMatch)
        tap(app.buttons["会計を取り消す"])
        tap(app.buttons["未会計に戻す"])
        XCTAssertTrue(app.buttons["会計"].waitForExistence(timeout: 10))
    }

    @MainActor
    func testRailKeepsMemoAfterAddingTea() throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .pad)
        let app = launch(["--order-with-memo"])
        let card = app.buttons.matching(NSPredicate(format: "label CONTAINS '#007' AND label CONTAINS '先に提供'")).firstMatch
        tap(card)
        let originalHeight = card.frame.height
        tap(app.buttons["注文の修正・追加"])
        tap(app.buttons["メニューを追加"])
        tap(button(app, starting: "紅茶"))
        tap(app.buttons["完了"])
        tap(app.buttons["訂正を保存"])
        XCTAssertTrue(button(app, starting: "紅茶 × 1").waitForExistence(timeout: 10))
        capture(app, "追加後の注文ボード")
        XCTAssertTrue(card.exists)
        XCTAssertTrue(card.label.contains("紅茶"))
        XCTAssertGreaterThan(card.frame.height, originalHeight)
    }

    @MainActor
    func testCorrectAndCompleteOrder() {
        let app = submitOrder()
        tap(app.buttons["注文の修正・追加"])
        tap(app.buttons["カフェラテを増やす"])
        tap(app.buttons["訂正を保存"])
        let line = button(app, starting: "カフェラテ（L） × 2")
        tap(line)
        if UIDevice.current.userInterfaceIdiom == .phone {
            tap(button(app, starting: "今日のお渡し済み"))
        }
        XCTAssertTrue(app.staticTexts["お渡し済み"].firstMatch.waitForExistence(timeout: 10))
    }

    @MainActor
    func testCanCheckAndUndoBeforeServerResponds() {
        let app = launch(["--hold-board-checks"])
        tap(app.buttons["注文ボード"])
        let latte = button(app, starting: "カフェラテ × 1")
        let tea = button(app, starting: "紅茶 × 1")
        tap(latte)
        XCTAssertEqual(latte.value as? String, "提供済み")
        XCTAssertTrue(tea.isEnabled)
        XCTAssertTrue(app.staticTexts["注文 1 件を同期中"].exists)
        capture(app, "提供の同期中")
        tap(latte)
        XCTAssertEqual(latte.value as? String, "未提供")
        tap(tea)
        XCTAssertEqual(tea.value as? String, "提供済み")
        XCTAssertTrue(latte.isEnabled)
    }

    @MainActor
    func testClearingSearchAndAddingItemRestoresBoardTab() {
        let app = launch()
        let query = app.textFields["商品名・カテゴリで検索"]
        tap(query)
        query.typeText("tea")
        tap(app.buttons["条件をクリア"])
        tap(button(app, starting: "紅茶"))
        XCTAssertTrue(app.buttons["注文を確認"].waitForExistence(timeout: 10))
        let dismissed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"),
                                                   object: app.keyboards.firstMatch)
        XCTAssertEqual(XCTWaiter.wait(for: [dismissed], timeout: 8), .completed)
        tap(app.buttons["注文ボード"])
        XCTAssertTrue(app.buttons["注文ボードの設定"].waitForExistence(timeout: 10))
    }

    @MainActor
    func testSwitchWorkspaceAndReadCustomer() {
        let app = launch()
        tap(app.buttons["サイドメニュー"])
        tap(button(app, starting: "メニュー・顧客"))
        XCTAssertTrue(app.buttons["メニューを追加"].waitForExistence(timeout: 10))
        capture(app, "メニュー")
        tap(app.buttons["顧客"])
        tap(button(app, starting: "テスト 花子"))
        XCTAssertTrue(app.navigationBars["顧客詳細"].waitForExistence(timeout: 8))
    }
}
