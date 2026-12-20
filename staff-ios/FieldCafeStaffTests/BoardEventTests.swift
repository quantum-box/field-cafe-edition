import XCTest
@testable import FieldCafeStaff

final class BoardEventTests: XCTestCase {
    func testOnlyMutationsSignalTheBoard() {
        XCTAssertEqual(BoardEvent.mutation("POST", "/v1/orders"), .changed)
        XCTAssertEqual(BoardEvent.mutation("POST", "/v1/orders/co_1/board-served"), .changed)
        XCTAssertEqual(BoardEvent.mutation("POST", "/v1/orders/co_1/counter-payment"), .changed)
        XCTAssertEqual(BoardEvent.mutation("PUT", "/v1/order-board"), .settings)
        XCTAssertNil(BoardEvent.mutation("GET", "/v1/orders"))
        XCTAssertNil(BoardEvent.mutation("POST", "/v1/menu"))
    }
}
