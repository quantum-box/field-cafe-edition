import XCTest
import UniformTypeIdentifiers
import UIKit
@testable import FieldCafeStaff

final class MenuAndAgentTests: XCTestCase {
    private var item: MenuItem {
        MenuItem(id: "latte", name: "カフェラテ", description: nil, price: 480, category: "ドリンク", published: true,
                 orderable: true, storefrontProductId: nil, imageUrls: nil, saleStartsAt: "2026-12-01T10:30:00+09:00",
                 saleEndsAt: "2027-01-01T00:00:00+09:00")
    }
    private var variant: EditableVariant {
        EditableVariant(id: "size", name: "L", code: "L", status: "ACTIVE", unitAmount: 580)
    }
    private var options: EditableGroup {
        let option = EditableGroup.Option(id: "own", name: "持参", priceDelta: -50, currency: "JPY", status: "ACTIVE")
        return EditableGroup(id: "cup", name: "カップ", selectionType: "single", minSelect: 0, maxSelect: 1,
                             status: "ACTIVE", presetId: nil, options: [option])
    }

    func testJSTDayBoundaries() throws {
        XCTAssertEqual(Japan.day(try XCTUnwrap(Japan.date("2026-12-31T14:59:59.123Z"))), "2026-12-31")
        XCTAssertEqual(Japan.day(try XCTUnwrap(Japan.date("2026-12-31T15:00:00Z"))), "2027-01-01")
        XCTAssertEqual(Japan.clock(try XCTUnwrap(Japan.date("2026-12-31T23:59:00"))), "23:59")
        XCTAssertNil(Japan.date("invalid"))
    }

    func testSalePeriodShortcutsAndYearlessDatesUseJapanTime() throws {
        let now = try XCTUnwrap(Japan.date("2026-11-30T15:01:00Z"))
        var sale = SaleWindow()
        sale.startToday(now)
        sale.throughMonthEnd(now)
        XCTAssertEqual(sale.startsAt, "2026-12-01T00:00:00+09:00")
        XCTAssertEqual(sale.endsAt, "2027-01-01T00:00:00+09:00")
        let winter = try SaleWindow(from: "１２／２０", through: "1月10日", today: now)
        XCTAssertEqual(winter.startsAt, "2026-12-20T00:00:00+09:00")
        XCTAssertEqual(winter.endsAt, "2027-01-11T00:00:00+09:00")
        let leap = try SaleWindow(from: "2027-12-20", through: "2/29", today: now)
        XCTAssertEqual(leap.endsAt, "2028-03-01T00:00:00+09:00")
        XCTAssertThrowsError(try SaleWindow(from: "12/20", through: "2026/01/10", today: now))
        XCTAssertThrowsError(try SaleWindow(from: "2/30", through: "", today: now))
        XCTAssertThrowsError(try SaleWindow(from: "12/20", through: "2/29", today: now))
        XCTAssertEqual(try SaleWindow(from: "", through: ""), SaleWindow())
    }

    func testCopySourcesAndSetPricePreview() {
        XCTAssertTrue(MenuItem.copySources([item], excluding: item.id).isEmpty)
        XCTAssertEqual(MenuItem.copySources([item, item], excluding: nil), [item])
        let preset = OptionPreset(id: "set", name: "容器", optionGroups: [options], productCount: 2)
        XCTAssertEqual(preset.summary, "カップ　持参 -50円")
    }

    func testMenuPhotoRejectsEmptyAndOversizeData() throws {
        XCTAssertThrowsError(try MenuPhoto(Data(), use: .product))
        XCTAssertThrowsError(try MenuPhoto(Data(count: MenuPhoto.limit + 1), use: .extraction))
        XCTAssertEqual(try MenuPhoto(Data(count: MenuPhoto.limit), use: .product).contentType, "image/jpeg")
        let image = Data([1])
        XCTAssertEqual(try MenuPhoto(image, type: .webP, use: .product).contentType, "image/webp")
        XCTAssertEqual(try MenuPhoto(image, type: .heic, use: .extraction).contentType, "image/heic")
        XCTAssertThrowsError(try MenuPhoto(image, type: .gif, use: .extraction))
        XCTAssertThrowsError(try MenuPhoto(image, type: .heic, use: .product))
    }

    @MainActor
    func testPickedFilesKeepNamesAndContentsAndRejectNonImages() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: directory) }
        let url = directory.appendingPathComponent("メニュー.png")
        let bytes = UIGraphicsImageRenderer(size: CGSize(width: 1, height: 1)).pngData { _ in }
        try bytes.write(to: url)
        let attachment = try Attachment.read(url)
        XCTAssertEqual(attachment.name, "メニュー.png")
        XCTAssertEqual(attachment.contentType, "image/png")
        XCTAssertEqual(attachment.bytes, bytes)
        XCTAssertEqual(try MenuPhoto(file: url, use: .product).data, bytes)
        XCTAssertEqual(try MenuPhoto(file: url, use: .extraction).contentType, "image/png")
        try Data("画像ではありません".utf8).write(to: url, options: .atomic)
        XCTAssertThrowsError(try MenuPhoto(file: url, use: .product))
    }

    func testPhotoBatchChecksEverySelectionBeforeSavingAndSkipsCompletedRows() throws {
        let candidates = #"[{"name":" ラテ ","price":480},{"name":"紅茶","price":null},{"name":null,"price":400}]"#
        var rows: [MenuImportRow] = try decode(Data(candidates.utf8))
        XCTAssertEqual(rows[0].draft.name, "ラテ")
        XCTAssertEqual(rows[1].draft.price, "")
        XCTAssertThrowsError(try MenuImportRow.pending(&rows))
        XCTAssertNotNil(rows[1].error)
        rows[1].draft.price = "４００"
        XCTAssertThrowsError(try MenuImportRow.pending(&rows))
        XCTAssertNotNil(rows[2].error)
        rows[2].selected = false
        let pending = try MenuImportRow.pending(&rows)
        XCTAssertEqual(pending.map { $0.1.price }, [480, 400])
        XCTAssertTrue(pending.allSatisfy { !$0.1.published })
        XCTAssertNil(rows[1].error)
        rows[0].saved = true
        XCTAssertEqual(try MenuImportRow.pending(&rows).map { $0.0 }, [1])
    }

    func testEditingNamePreservesRawDatesAndUnloadedSelections() throws {
        var draft = MenuDraft(item)
        draft.name = "ラテ"
        let change = try jsonObject(draft.change())
        XCTAssertNil(change["saleStartsAt"])
        XCTAssertNil(change["saleEndsAt"])
        XCTAssertNil(change["variants"])
        XCTAssertNil(change["optionGroups"])
        XCTAssertEqual(draft.sale.lastDay.map(Japan.day), "2026-12-31")
        draft.sale.start = nil
        draft.sale.lastDay = Japan.date("2026-12-24T00:00:00+09:00")
        let edited = try jsonObject(draft.change())
        XCTAssertTrue(edited["saleStartsAt"] is NSNull)
        XCTAssertEqual(edited["saleEndsAt"] as? String, "2026-12-25T00:00:00+09:00")
        draft.sale.start = Japan.date("2026-12-25T00:00:00+09:00")
        XCTAssertThrowsError(try draft.change())
    }

    func testRemovalArchivesVariantAndClearsGroups() throws {
        var draft = MenuDraft(item)
        draft.setVariants([variant])
        draft.setGroups([options])
        XCTAssertNil(try draft.change().variants)
        XCTAssertNil(try draft.change().optionGroups)
        draft.variants.removeAll()
        draft.groups.removeAll()
        let change = try draft.change()
        XCTAssertEqual(change.variants?.first?.id, variant.id)
        XCTAssertEqual(change.variants?.first?.status, "ARCHIVED")
        XCTAssertEqual(change.optionGroups?.count, 0)
    }

    func testCopyDoesNotRetainProductIDsOrDuplicateNames() throws {
        var draft = MenuDraft(item)
        draft.copy(from: item, variants: [variant], groups: [options])
        draft.copy(from: item, variants: [variant], groups: [options])
        let change = try draft.change()
        XCTAssertEqual(change.variants?.count, 1)
        XCTAssertNil(change.variants?.first?.id)
        XCTAssertNil(change.variants?.first?.code)
        XCTAssertEqual(change.optionGroups?.count, 1)
        XCTAssertNil(change.optionGroups?.first?.id)
        XCTAssertNil(change.optionGroups?.first?.options.first?.id)
        XCTAssertEqual(change.optionGroups?.first?.options.first?.priceDelta, -50)
        let preset = OptionPreset(id: "set", name: "容器", optionGroups: [options], productCount: 2)
        draft.toggle(preset)
        XCTAssertEqual(try draft.change().optionGroups?.last?.presetId, preset.id)
        draft.toggle(preset)
        XCTAssertEqual(try draft.change().optionGroups?.count, 1)
    }

    func testStreamingHandlesJapaneseAcrossByteAndLineBoundaries() throws {
        let wire = ": ping\r\n\r\ndata: {\"type\":\"text\",\r\ndata: \"text\":\"抹茶\"}\r\n\r\ndata:{\"type\":\"done\"}\n\n"
        var reader = EventReader()
        let events = try wire.utf8.compactMap { try reader.feed($0) }
        XCTAssertEqual(events.map(\.type), ["text", "done"])
        XCTAssertEqual(events.first?.text, "抹茶")
    }

    @MainActor
    func testAgentKeepsFinalAnswerAfterPreambleAndTool() {
        let messages: [AgentChat.Message] = [
            .init(kind: .user, text: "昨日の注文数は？"),
            .init(kind: .reply("assistant"), text: "7 件です。"),
            .init(kind: .user, text: "今日も 7 件ですか？"),
            .init(kind: .reply("say"), text: "注文を確認します。"),
            .init(kind: .tool("orders", true), text: "Field の操作")
        ]
        XCTAssertEqual(AgentChat.completionText(" 7 件です。\n", after: messages), "7 件です。")
        XCTAssertEqual(AgentChat.completionText("Field の操作", after: messages), "Field の操作")
        XCTAssertNil(AgentChat.completionText(" \n", after: messages))
    }

    @MainActor
    func testAgentSuppressesOnlyAlreadyDisplayedCompletionInThisTurn() {
        let messages: [AgentChat.Message] = [
            .init(kind: .user, text: "注文数は？"),
            .init(kind: .reply("ask"), text: "本日分ですね。"),
            .init(kind: .reply("assistant"), text: "合計 7 件です。")
        ]
        XCTAssertNil(AgentChat.completionText("  合計 7 件です。\n", after: messages))
        XCTAssertNil(AgentChat.completionText("本日分ですね。合計 7 件です。", after: messages))
        XCTAssertEqual(AgentChat.completionText("合計 7 件です。未会計は 2 件です。", after: messages),
                       "合計 7 件です。未会計は 2 件です。")
        let completed = [AgentChat.Message(kind: .reply("attempt_completion"), text: "受付完了")]
        XCTAssertNil(AgentChat.completionText("受付完了", after: completed))
    }

    func testAgentFilesOnlyInlineSmallSupportedAttachments() throws {
        let uploads = ["text/csv", "application/pdf", "application/zip"].enumerated().map { i, mime in
            let part = Attachment(name: "menu\(i)", contentType: mime, bytes: Data("珈琲".utf8))
            return (AgentFile(id: "file\(i)", name: part.name, content_type: mime, size: part.bytes.count), part)
        }
        let request = try AgentRequest(text: "要約", previous: [], uploads: uploads)
        XCTAssertEqual(request.attachments.count, 1)
        XCTAssertEqual(request.files.count, 3)
        XCTAssertTrue(request.task.contains("read_with_field_read_attachment"))
        XCTAssertTrue(request.task.contains("pass_by_attachmentId"))
        XCTAssertEqual(request.attachments.first?.data, uploads[0].1.bytes)
    }

    func testPreviousPDFIsReadableEvenWithAGenericContentType() throws {
        let pdf = AgentFile(id: "file1", name: "メニュー.PDF", content_type: "application/octet-stream", size: 1024)
        let next = try AgentRequest(text: "続けて価格も教えて", previous: [pdf], uploads: [])
        XCTAssertEqual(next.files.map(\.id), [pdf.id])
        XCTAssertTrue(next.attachments.isEmpty)
        XCTAssertTrue(next.task.contains("read_with_field_read_attachment"))
        XCTAssertFalse(next.task.contains("attached_inline"))
    }

    func testCallbackOnlyAcceptsOneCodeWithMatchingStateAndRedirect() throws {
        let web = try WebLogin(method: .passkey)
        let path = WebLogin.redirect + "?code=abc&state="
        XCTAssertEqual(try web.code(from: XCTUnwrap(URL(string: path + web.state))), "abc")
        XCTAssertThrowsError(try web.code(from: XCTUnwrap(URL(string: path + "wrong"))))
        XCTAssertThrowsError(try web.code(from: XCTUnwrap(URL(string: path + web.state + "&code=x"))))
        XCTAssertThrowsError(try web.code(from: XCTUnwrap(URL(string: path + web.state + "&error=denied"))))
        XCTAssertThrowsError(try web.code(from: XCTUnwrap(URL(string: "https://example.com?code=abc&state=" + web.state))))
    }
}
