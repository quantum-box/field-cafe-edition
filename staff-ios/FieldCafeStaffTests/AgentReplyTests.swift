import XCTest
@testable import FieldCafeStaff

final class AgentReplyTests: XCTestCase {
    func testAlignedTableKeepsEmptyColumnsAndInlineText() throws {
        let document = AgentDocument("""
        ## 今日の注文

        | 商品 | 数量 | 状態 |
        | :--- | ---: | :---: |
        | **ラテ** | 2 | 準備中 |
        | 紅茶 | | 提供済み |
        """)
        XCTAssertEqual(document.blocks.count, 2)
        guard case .heading(2, let title) = document.blocks.first,
              case .table(let table) = document.blocks.last else { return XCTFail("見出しと表") }
        XCTAssertEqual(String(title.characters), "今日の注文")
        XCTAssertEqual(table.alignment, [.left, .right, .center])
        XCTAssertEqual(table.rows.count, 3)
        let latte = try XCTUnwrap(table.rows[1]?[0])
        XCTAssertEqual(String(latte.characters), "ラテ")
        XCTAssertEqual(latte.inlinePresentationIntent, .stronglyEmphasized)
        XCTAssertTrue(table.rows[2]?[1]?.characters.isEmpty ?? true)
        XCTAssertEqual(String(try XCTUnwrap(table.rows[2]?[2]).characters), "提供済み")
    }

    func testBlocksWhileStreamingAndLineBreaks() {
        let document = AgentDocument("""
        一行目
        二行目
        三行目

        - [x] 完了
          - 詳細

        1. 次の注文

        > 注意

        ---

        ```swift
        let count = 2
        """)
        guard document.blocks.count == 7,
              case .paragraph(let paragraph) = document.blocks[0],
              case .item(0, "☑", let checked) = document.blocks[1],
              case .item(1, "◦", _) = document.blocks[2],
              case .item(0, "1.", _) = document.blocks[3],
              case .quote = document.blocks[4],
              case .rule = document.blocks[5],
              case .code(let source) = document.blocks[6] else { return XCTFail("ブロックの順序") }
        XCTAssertEqual(String(paragraph.characters), "一行目\n二行目\n三行目")
        XCTAssertEqual(String(checked.characters), "完了")
        XCTAssertEqual(source.trimmed, "let count = 2")
    }

    func testUnknownMetadataDoesNotStopRepliesAndDiagnosticsRemainPrivate() throws {
        let event: AgentEvent = try decode(Data(#"{"type":"field_tool","operation":"unknown","args":[],"result":{}}"#.utf8))
        XCTAssertEqual(event.toolLabel, "Field の操作")
        let error: AgentEvent = try decode(Data(#"{"type":"error","error":"注文を確認してください。"}"#.utf8))
        XCTAssertTrue(error.failureMessage.contains("注文を確認してください。"))
        let internalError: AgentEvent = try decode(Data(#"{"type":"error","message":"顧客 cn_abcdef123 がありません。"}"#.utf8))
        XCTAssertEqual(internalError.failureMessage, "Field Agent が途中で停止しました。")
    }

    @MainActor
    func testOperationsUseFinalLabelsAndKeepFailedAndInterruptedCounts() async throws {
        let session = StaffSession(keychain: Keychain(service: "tests." + UUID().uuidString))
        let tenant = Tenant(id: "test", name: "テスト", platformId: nil)
        let chat = AgentChat(client: CafeClient(session: session, tenant: tenant))
        let stream = [
            #"{"type":"say","text":"確認します"}"#,
            #"{"type":"tool_call_pending","tool_name":"field_search_operations","args":"{\"query\":\"本日の売上\"}","tool_id":"a"}"#,
            #"{"type":"field_tool","tool_id":"a","state":"done"}"#,
            #"{"type":"tool_call_pending","tool_name":"field_execute_operation","tool_id":"b"}"#,
            #"{"type":"field_tool","tool_name":"field_execute_operation","operation":{"method":"GET","summary":"注文一覧"},"tool_id":"b","state":"error"}"#,
            #"{"type":"tool_call_pending","tool_name":"field_execute_operation","operation":{"method":"POST"},"tool_id":"c"}"#,
            #"{"type":"attempt_completion","result":"再度お試しください"}"#
        ]
        for line in stream { chat.receive(try decode(Data(line.utf8))) }
        chat.foldOperations()
        chat.foldOperations()
        XCTAssertEqual(chat.messages.map(\.text), ["確認します", "3 件の操作（1 件失敗）（1 件未確認）", "再度お試しください"])
        guard chat.messages.count == 3, case .summary(let tools) = chat.messages[1].kind else { return XCTFail("操作のまとめ") }
        XCTAssertEqual(tools.map(\.label), ["「本日の売上」の操作を探す", "注文一覧", "データを書き込む"])
        XCTAssertEqual(tools.map(\.succeeded), [true, false, nil])
    }
}
