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

    // 遅い CI では、タップの直後はまだ入力欄にフォーカスが無いことがある。当たるまで待ってから入力する。
    @MainActor
    private func focus(_ field: XCUIElement, file: StaticString = #filePath, line: UInt = #line) {
        tap(field, file: file, line: line)
        let focused = NSPredicate(format: "hasKeyboardFocus == true")
        if XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: focused, object: field)], timeout: 5) == .completed { return }
        field.tap()
        XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: focused, object: field)], timeout: 10),
                       .completed, "入力欄にフォーカスが当たりません", file: file, line: line)
    }

    @MainActor
    private func button(_ app: XCUIApplication, starting text: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", text)).firstMatch
    }

    @MainActor
    private func expectValue(_ element: XCUIElement, _ value: String, file: StaticString = #filePath, line: UInt = #line) {
        let ready = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", value), object: element)
        XCTAssertEqual(XCTWaiter.wait(for: [ready], timeout: 10), .completed, file: file, line: line)
    }

    @MainActor
    private func capture(_ app: XCUIApplication, _ name: String) {
        let image = XCTAttachment(screenshot: app.screenshot())
        image.name = name
        image.lifetime = .keepAlways
        add(image)
    }

    @MainActor
    func testLiveMenu() {
        let app = launch(["--live-menu"])
        tap(app.buttons["音声で候補を表示"])
        tap(app.buttons["開始"])
        let latte = app.buttons["live-latte"]
        XCTAssertTrue(latte.waitForExistence(timeout: 35))
        XCTAssertFalse(app.buttons["注文を確認"].exists)
        XCTAssertTrue(app.staticTexts["カフェラテをください"].exists)
        XCTAssertTrue(app.staticTexts["AI の候補"].waitForExistence(timeout: 5))
        capture(app, "live-menu")
        tap(latte)
        tap(button(app, starting: "L"))
        tap(button(app, starting: "HOT"))
        tap(app.buttons["¥550 で追加"])
        tap(app.buttons["注文を確認"])
        tap(app.buttons["キャンセル"])
        XCTAssertTrue(app.buttons["音声で候補を表示"].waitForExistence(timeout: 5))
        XCTAssertFalse(latte.exists)
        XCTAssertFalse(app.staticTexts["カフェラテをください"].exists)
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
        tap(app.buttons["サイドメニュー"])
        tap(button(app, starting: "メニュー・顧客"))
        tap(app.buttons["メニュー管理"])
        tap(app.buttons["割引管理"])
        tap(app.buttons["閉じる"])
        tap(app.buttons["サイドメニュー"])
        tap(app.buttons["注文"])
        tap(button(app, starting: "紅茶、"))
        tap(app.buttons["割引"])
        let discount = app.buttons["discount.d"]
        XCTAssertTrue(discount.waitForExistence(timeout: 8))
        XCTAssertFalse(discount.isEnabled)
        tap(app.buttons["すべて"])
        tap(button(app, starting: "紅茶、"))
        tap(app.buttons["割引"])
        tap(discount)
        let review = app.buttons["注文を確認"]
        let tabs = app.tabBars.firstMatch
        XCTAssertTrue(review.waitForExistence(timeout: 8))
        XCTAssertTrue(tabs.waitForExistence(timeout: 8))
        capture(app, "割引適用後の注文入力")
        XCTAssertLessThanOrEqual(review.frame.maxY, tabs.frame.minY)
        tap(review)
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
        focus(amount)
        if UIDevice.current.userInterfaceIdiom == .pad {
            // XCUI switches keyboards while typing. Finish editing before tapping a button on the moving sheet.
            amount.typeText("50\n")
            let hidden = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"),
                                                   object: app.keyboards.firstMatch)
            XCTAssertEqual(XCTWaiter.wait(for: [hidden], timeout: 8), .completed)
        } else {
            amount.typeText("50")
        }
        expectValue(amount, "50")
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
    func testServingChecklistCanBeCorrectedBeforeHandover() {
        let app = launch(["--serving-checklist"])
        tap(app.buttons["注文ボード"])
        let main = app.buttons["serve.line.main"]
        let starter = app.buttons["serve.line.included:前菜"]
        let bread = app.buttons["serve.line.included:パン"]
        tap(starter)
        expectValue(starter, "提供済み")
        expectValue(main, "未提供")
        XCTAssertEqual(app.staticTexts["serving.remaining"].label, "あと2品をチェックするとお渡し完了")
        XCTAssertFalse(app.buttons["「お渡し済み」にする"].exists)
        if UIDevice.current.userInterfaceIdiom == .pad {
            let card = app.buttons.matching(NSPredicate(format: "label CONTAINS 'チーズ抜き' AND label CONTAINS '1/3'")).firstMatch
            XCTAssertTrue(card.waitForExistence(timeout: 10))
        }
        capture(app, "swift-serving-one")
        tap(bread)
        expectValue(bread, "提供済み")
        XCTAssertEqual(app.staticTexts["serving.remaining"].label, "あと1品をチェックするとお渡し完了")
        capture(app, "swift-serving-two")
        tap(bread)
        expectValue(bread, "未提供")
        expectValue(starter, "提供済み")
        tap(main)
        tap(bread)
        if UIDevice.current.userInterfaceIdiom == .phone {
            tap(button(app, starting: "今日のお渡し済み"))
        }
        XCTAssertTrue(app.staticTexts["お渡し済み"].firstMatch.waitForExistence(timeout: 10))
        expectValue(main, "提供済み")
        let locked = XCTNSPredicateExpectation(predicate: NSPredicate(format: "enabled == false"), object: bread)
        XCTAssertEqual(XCTWaiter.wait(for: [locked], timeout: 10), .completed)
        capture(app, "swift-serving-finished")
    }

    @MainActor
    func testChooseMenuAndEnterTheFirstSide() {
        let app = launch(["--serving-checklist"])
        tap(app.buttons["注文ボード"])
        tap(app.buttons["注文ボードの設定"])
        tap(app.buttons["ボロネーゼに付く品 2 を削除"])
        tap(app.buttons["ボロネーゼに付く品 1 を削除"])
        tap(app.buttons["メニューを選ぶ"])
        let pasta = button(app, starting: "ボロネーゼ")
        XCTAssertTrue(pasta.waitForExistence(timeout: 12))
        capture(app, "swift-serving-picker")
        let search = app.textFields["メニューを検索"]
        tap(search)
        search.typeText("ボロ")
        XCTAssertFalse(button(app, starting: "紅茶").exists)
        tap(pasta)
        let name = app.textFields["ボロネーゼに付く品 1"]
        tap(name)
        XCTAssertFalse(app.buttons["ボロネーゼに付く品 2 を削除"].exists)
        XCTAssertFalse(app.buttons["保存"].isEnabled)
        name.typeText("Bread\n")
        tap(app.buttons["保存"])
        XCTAssertTrue(app.buttons["serve.line.included:Bread"].waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["serve.line.included:前菜"].exists)
    }

    @MainActor
    func testRegisterSidesFromMenuAndRetryOnlyTheChecklist() {
        let app = launch(["--serving-checklist", "--fail-serving-save"])
        tap(app.buttons["サイドメニュー"])
        tap(button(app, starting: "メニュー・顧客"))
        tap(button(app, starting: "ボロネーゼ"))
        XCTAssertTrue(app.staticTexts["前菜・パン"].waitForExistence(timeout: 10))
        tap(app.buttons["編集"])
        let add = app.buttons["品を足す"]
        XCTAssertTrue(add.waitForExistence(timeout: 10))
        if !add.isHittable { app.swipeUp() }
        capture(app, "swift-menu-serving")
        tap(add)
        let third = app.textFields["ボロネーゼに付く品 3"]
        focus(third)
        third.typeText("Dolce\n")
        expectValue(third, "Dolce")
        tap(app.buttons["保存"])
        let partial = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "メニューは保存しましたが")).firstMatch
        XCTAssertTrue(partial.waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["選択肢"].exists)
        capture(app, "swift-menu-serving-retry")
        tap(app.buttons["保存"])
        XCTAssertTrue(app.staticTexts["前菜・パン・Dolce"].waitForExistence(timeout: 10))
        tap(app.navigationBars.buttons.firstMatch)
        tap(app.buttons["サイドメニュー"])
        tap(button(app, starting: "注文"))
        tap(app.buttons["注文ボード"])
        XCTAssertTrue(app.buttons["serve.line.included:Dolce"].waitForExistence(timeout: 10))
    }

    @MainActor
    func testServingSettingsApplyUntilTheFirstCheck() {
        let app = launch(["--serving-checklist"])
        tap(app.buttons["注文ボード"])
        tap(app.buttons["注文ボードの設定"])
        let add = app.buttons["品を足す"]
        XCTAssertTrue(add.waitForExistence(timeout: 10))
        capture(app, "swift-serving-settings")
        tap(add)
        let third = app.textFields["ボロネーゼに付く品 3"]
        tap(third)
        third.typeText("Soup")
        expectValue(third, "Soup")
        tap(app.buttons["保存"])
        let hidden = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"),
                                               object: app.keyboards.firstMatch)
        XCTAssertEqual(XCTWaiter.wait(for: [hidden], timeout: 12), .completed)
        let soup = app.buttons["serve.line.included:Soup"]
        tap(soup)
        expectValue(soup, "提供済み")
        tap(app.buttons["注文ボードの設定"])
        tap(app.buttons["ボロネーゼに付く品 3 を削除"])
        tap(app.buttons["保存"])
        tap(app.buttons["注文履歴"])
        tap(app.buttons["history.order"].firstMatch)
        XCTAssertTrue(soup.waitForExistence(timeout: 10))
        expectValue(soup, "提供済み")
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
    func testQRDetailIncludesAdditionsAndSeparatesStaffOrders() throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .pad)
        let app = launch(["--table-orders"])
        let extra = app.buttons.matching(NSPredicate(format: "label CONTAINS '#011'")).firstMatch
        tap(extra)
        XCTAssertTrue(app.staticTexts["#010"].waitForExistence(timeout: 8))
        XCTAssertTrue(app.staticTexts["#011"].exists)
        XCTAssertFalse(app.staticTexts["#012"].exists)
        let paid = app.buttons.matching(NSPredicate(format: "label CONTAINS '#012'")).firstMatch
        XCTAssertTrue(paid.label.contains("クレジット"))
        capture(app, "卓上QRの追加注文")
        tap(paid)
        XCTAssertTrue(app.staticTexts["#012"].waitForExistence(timeout: 8))
        XCTAssertFalse(app.staticTexts["#010"].exists)
    }

    @MainActor
    func testCancelledHistoryShowsTotalsWithoutPaymentControls() {
        let app = launch(["--cancelled-history"])
        tap(app.buttons["注文履歴"])
        tap(app.buttons["history.order"].firstMatch)
        let summary = app.descendants(matching: .any)
        XCTAssertTrue(summary.matching(NSPredicate(format: "label CONTAINS '返金済み'")).firstMatch.waitForExistence(timeout: 8))
        XCTAssertTrue(app.staticTexts["小計 ¥550 − ランチ割引 ¥50"].exists)
        XCTAssertTrue(app.staticTexts["¥500"].exists)
        XCTAssertTrue(app.staticTexts["テスト 花子 様"].exists)
        XCTAssertTrue(summary.matching(NSPredicate(format: "label CONTAINS '10:20'")).firstMatch.exists)
        XCTAssertFalse(app.buttons["会計"].exists)
        XCTAssertFalse(app.buttons["会計を取り消す"].exists)
        XCTAssertFalse(app.buttons["注文の修正・追加"].exists)
        capture(app, "取消済みの注文履歴")
    }

    @MainActor
    func testSearchStoreAndRecommendBeforeFirstItem() {
        let app = launch(["--several-stores", "--suggestions"])
        XCTAssertTrue(app.staticTexts["AI のおすすめ"].firstMatch.waitForExistence(timeout: 10))
        capture(app, "最初のおすすめ")
        tap(app.buttons["お店を選ぶ"].firstMatch)
        let query = app.textFields["お店を検索"]
        tap(query)
        query.typeText("西")
        XCTAssertFalse(app.buttons["本店"].exists)
        capture(app, "お店の検索")
        tap(app.buttons["西口店"])
        XCTAssertTrue(app.buttons["西口店"].firstMatch.waitForExistence(timeout: 8))
        tap(button(app, starting: "紅茶"))
        XCTAssertTrue(app.buttons["注文を確認"].waitForExistence(timeout: 8))
        XCTAssertFalse(app.staticTexts["AI のおすすめ"].firstMatch.exists)
    }

    @MainActor
    func testCopyMenuChoicesAndEnterSaleWindow() {
        let app = launch()
        tap(app.buttons["サイドメニュー"])
        tap(button(app, starting: "メニュー・顧客"))
        tap(app.buttons["メニューを追加"])
        XCTAssertTrue(app.buttons["メニュー表の写真からまとめて追加"].waitForExistence(timeout: 8))
        tap(app.buttons["選択肢"])
        tap(app.buttons["ほかのメニューから写す"])
        let query = app.textFields["メニューを検索"]
        tap(query)
        query.typeText("400")
        tap(button(app, starting: "紅茶"))
        XCTAssertTrue(app.textFields["種類名"].waitForExistence(timeout: 10))
        XCTAssertEqual(app.textFields["種類名"].value as? String, "大きめ")
        capture(app, "種類と選択肢のコピー")
        tap(app.buttons["公開・期間"])
        tap(app.buttons["今日から"])
        tap(app.buttons["今月末まで"])
        XCTAssertEqual(app.switches["販売開始日"].value as? String, "1")
        XCTAssertEqual(app.switches["販売終了日"].value as? String, "1")
        capture(app, "販売期間")
        tap(app.buttons["期間なし"])
        tap(app.buttons["日付を入力"])
        let start = app.textFields["販売開始日（例　12/20）"]
        tap(start)
        start.typeText("12/20")
        let end = app.textFields["販売終了日（例　1/10）"]
        tap(end)
        end.typeText("1/10")
        tap(app.buttons["反映"])
        XCTAssertTrue(app.switches["販売終了日"].waitForExistence(timeout: 8))
        XCTAssertEqual(app.switches["販売終了日"].value as? String, "1")
    }

    @MainActor
    func testRetryingMenuLoadPreservesOtherEdits() {
        let app = launch(["--partial-menu"])
        tap(app.buttons["サイドメニュー"])
        tap(button(app, starting: "メニュー・顧客"))
        tap(button(app, starting: "紅茶"))
        tap(app.buttons["編集"])
        XCTAssertTrue(app.switches["売り切れ"].firstMatch.waitForExistence(timeout: 8))
        capture(app, "今日の販売")
        tap(app.buttons["選択肢"])
        let retry = app.buttons["もう一度試す"]
        XCTAssertTrue(retry.waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["ほかのメニューから写す"].exists)
        let required = app.switches["必須"]
        XCTAssertEqual(required.value as? String, "1")
        required.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.5)).tap()
        XCTAssertEqual(required.value as? String, "0")
        tap(retry)
        XCTAssertTrue(app.buttons["ほかのメニューから写す"].waitForExistence(timeout: 8))
        XCTAssertEqual(app.textFields["種類名"].value as? String, "大きめ")
        XCTAssertEqual(required.value as? String, "0")
    }

    @MainActor
    func testAgentShowsTableAndFoldedOperations() {
        let app = launch()
        tap(app.buttons["Agent"])
        tap(app.buttons["今日の注文状況を教えて"])
        XCTAssertTrue(app.staticTexts["今日の注文"].waitForExistence(timeout: 12))
        let operations = app.buttons.matching(NSPredicate(format: "label CONTAINS '2 件の操作'")).firstMatch
        XCTAssertFalse(app.staticTexts["今日の注文を取得"].exists)
        tap(operations)
        XCTAssertTrue(app.staticTexts["今日の注文を取得"].waitForExistence(timeout: 8))
        capture(app, "Agentの表と操作履歴")
        tap(operations)
        XCTAssertFalse(app.staticTexts["今日の注文を取得"].exists)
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
