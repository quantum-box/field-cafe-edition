import XCTest
import WebKit
@testable import FieldCafeStaff

final class LiveMenuTests: XCTestCase {
    func testInternalBuildOnlyEnablesConfiguredTenants() {
        XCTAssertFalse(LiveMenu.allowed("tn_test", configured: nil))
        XCTAssertFalse(LiveMenu.allowed("tn_test", configured: ""))
        XCTAssertFalse(LiveMenu.allowed("", configured: ""))
        XCTAssertFalse(LiveMenu.allowed("tn_other", configured: "tn_test"))
        XCTAssertTrue(LiveMenu.allowed("tn_test", configured: "tn_test"))
        let tenants = "tn_first,tn_second"
        XCTAssertTrue(LiveMenu.allowed("tn_first", configured: tenants))
        XCTAssertTrue(LiveMenu.allowed("tn_second", configured: tenants))
        XCTAssertFalse(LiveMenu.allowed("tn_sec", configured: tenants))
        XCTAssertFalse(LiveMenu.allowed("tn_other", configured: tenants))
        XCTAssertFalse(LiveMenu.allowed("tn_first,tn_second", configured: tenants))
    }

    func testPartialSpeechCanShowMenuBeforeToolCall() {
        let products = ["カフェラテ", "紅茶", "プリン"].map {
            Product(id: $0, name: $0, price: 500, orderable: $0 != "プリン", category: "店内",
                    soldAs: nil, photo: nil, search: MenuSearch($0))
        }
        XCTAssertEqual(LiveMenu.spokenProducts("かふぇ らてをひとつ", products: products), ["カフェラテ"])
        XCTAssertEqual(LiveMenu.spokenProducts("カフェラテ、あと紅茶", products: products), ["紅茶", "カフェラテ"])
        XCTAssertEqual(LiveMenu.spokenProducts("プリン", products: products), [])
        XCTAssertEqual(LiveMenu.spokenProducts("", products: products), [])
    }

    func testMenuBoundary() throws {
        let products = (0...4).map { Product(id: String($0), name: "商品\($0)", price: 500, orderable: $0 != 0,
                                            category: "ドリンク", soldAs: nil, photo: nil, search: MenuSearch("商品")) }
        XCTAssertEqual(LiveMenu.candidates(#"{"ids":["0","3","3","x","1","2","4"]}"#, products: products), ["3","1","2"])
        XCTAssertEqual(LiveMenu.candidates("null", products: products), [])
        let menu = RecommendationRequest(products: products, draft: OrderDraft()).candidates
        let body = try LiveMenu.payload(offer: "offer", menu: menu)
        let text = String(decoding: body, as: UTF8.self)
        XCTAssertFalse(text.contains("商品0"))
        XCTAssertTrue(text.contains("商品1"))
        XCTAssertTrue(text.contains("recommend_menu"))
    }
}

@MainActor
final class LiveMenuTransportTests: XCTestCase, WKScriptMessageHandler {
    private var offered: XCTestExpectation?

    func testSendOnlyOfferWithSilentTrack() async {
        let config = WKWebViewConfiguration()
        config.userContentController.add(self, name: "menu")
        defer { config.userContentController.removeScriptMessageHandler(forName: "menu") }
        let web = WKWebView(frame: .zero, configuration: config)
        let ready = expectation(description: "WebRTC offer")
        offered = ready
        web.loadHTMLString(MenuListener.page + """
        const context = new AudioContext()
        makeOffer(() => context.createMediaStreamDestination().stream)
          .then(offer => post({type:'offer', sdp:offer.sdp}))
          .catch(() => post({type:'error'}))
        </script>
        """, baseURL: URL(string: "https://live-menu.invalid/"))
        await fulfillment(of: [ready], timeout: 90)
        web.stopLoading()
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        let event = message.body as? [String: String]
        let sdp = event?["sdp"] ?? ""
        XCTAssertEqual(event?["type"], "offer")
        XCTAssertTrue(sdp.contains("m=audio"))
        XCTAssertTrue(sdp.contains("a=sendonly"))
        XCTAssertFalse(sdp.contains("a=sendrecv"))
        XCTAssertTrue(sdp.contains("m=application"))
        offered?.fulfill()
    }
}
