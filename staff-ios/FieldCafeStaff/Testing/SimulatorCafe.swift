#if DEBUG && targetEnvironment(simulator)
import Foundation

/// A local, closed set of responses for the UI test process. No request falls through to a live service.
final class SimulatorCafe: URLProtocol, @unchecked Sendable {
    @MainActor
    static func makeSession() -> StaffSession {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [SimulatorCafe.self]
        let keychain = Keychain(service: "FieldCafeStaff.UITests")
        for key in [Keychain.Account.tenant, .refresh, .pins] { keychain.save(nil, as: key) }
        let cache = StaffCache(folder: "UITests")
        cache.clear()
        return StaffSession(http: HTTP(session: URLSession(configuration: config)), keychain: keychain, cache: cache)
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    private static let shop = CoffeeShop()
    override func startLoading() {
        // Leave just this write unanswered. Normal polls must still return the old order.
        if request.url?.path.hasSuffix("/board-served") == true && Self.holdChecks { return }
        let json = Self.shop.response(for: request)
        let response = HTTPURLResponse(url: request.url!, statusCode: json == nil ? 404 : 200,
                                       httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data((json ?? "{}").utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    static let holdChecks = ProcessInfo.processInfo.arguments.contains("--hold-board-checks")
}

private final class CoffeeShop: @unchecked Sendable {
    private let lock = NSLock()
    private let arguments = ProcessInfo.processInfo.arguments
    private let startsWithMemo = ProcessInfo.processInfo.arguments.contains("--order-with-memo")
    private lazy var placed = startsWithMemo || arguments.contains("--cancelled-history")
    private var addedTea = false
    private var paid = false
    private var served = false
    private var stage = 0
    private var discount = 0
    private var quantity = 1
    private var failedVariantLoad = false
    private var failedServingSave = false
    // A second PATCH fails, so a retry that sends the menu again is caught.
    private var savedPasta = false

    private let pasta = ProcessInfo.processInfo.arguments.contains("--serving-checklist")
    private var board = BoardSettings.defaults
    private var started: ServingChecklist?
    private var checks = Set<String>()

    init() {
        board.servingChecklists = [:]
        if pasta {
            placed = true
            stage = 3
            board.servingChecklists = ["pd_pasta": ServingChecklist(includedItems: ["前菜", "パン"])]
        }
    }

    private func encode<T: Encodable>(_ data: T) -> String {
        String(decoding: try! JSONEncoder().encode(data), as: UTF8.self)
    }

    private func decode<T: Decodable>(_ type: T.Type, from request: URLRequest) -> T? {
        var data = request.httpBody ?? Data()
        if data.isEmpty, let stream = request.httpBodyStream {
            stream.open()
            defer { stream.close() }
            var buffer = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let length = stream.read(&buffer, maxLength: buffer.count)
                if length <= 0 { break }
                data.append(contentsOf: buffer.prefix(length))
            }
        }
        return try? JSONDecoder().decode(type, from: data)
    }

    private var position: ServingPosition {
        guard pasta, let recipe = started ?? board.servingChecklists?["pd_pasta"] else {
            return ServingPosition(servedItemIds: served ? ["line"] : [], servingParts: [:])
        }
        var parts = [ServingPart(id: "main", name: "ボロネーゼ", served: checks.contains("main"))]
        parts += recipe.includedItems.map { name in
            let id = "included:\(name)"
            return ServingPart(id: id, name: name, served: checks.contains(id))
        }
        return ServingPosition(servedItemIds: parts.allSatisfy(\.served) ? ["line"] : [],
                               servingParts: ["line": parts])
    }

    func response(for request: URLRequest) -> String? {
        lock.lock()
        defer { lock.unlock() }
        let path = request.url?.path ?? ""
        switch path {
        case "/v1/public/demo/login":
            return #"{"AuthenticationResult":{"AccessToken":"ui-test"}}"#
        case "/v1/session":
            return #"{"stores":[{"id":"tn_test","name":"テストカフェ","platformId":"tn_suite"}]}"#
        default: break
        }
        guard request.value(forHTTPHeaderField: "Authorization") == "Bearer ui-test",
              request.value(forHTTPHeaderField: "x-operator-id") == "tn_test" else { return nil }

        let categories = #"[{"id":"drink","name":"ドリンク"},{"id":"dessert","name":"デザート"}]"#
        let menu = pasta ? #"""
        [{"id":"pd_pasta","name":"ボロネーゼ","price":1280,"categoryId":"meal","category":"食事","published":true,"orderable":true},
         {"id":"tea","name":"紅茶","price":400,"categoryId":"drink","category":"ドリンク","published":true,"orderable":true}]
        """# : #"""
        [{"id":"latte","name":"カフェラテ","price":480,"categoryId":"drink","category":"ドリンク","published":true,"orderable":true},
         {"id":"tea","name":"紅茶","price":400,"storefrontProductId":"tea","categoryId":"drink","category":"ドリンク","published":true,"orderable":true},
         {"id":"pudding","name":"プリン","price":450,"categoryId":"dessert","category":"デザート","published":true,"orderable":false}]
        """#
        let stageName = BoardStage.statuses[stage]
        let status = paid ? "paid" : "unpaid"
        let amount = quantity * (pasta ? 1280 : 550) + (addedTea ? 400 : 0) - discount
        let memo = startsWithMemo ? #","note":"先に提供""# : ""
        let tea = addedTea ? #",{"itemId":"extra","productId":"tea","name":"紅茶","quantity":1,"amount":400,"options":[]}"# : ""
        let items = pasta ? #"""
        [{"itemId":"line","productId":"pd_pasta","name":"ボロネーゼ","quantity":1,"amount":1280,"options":[],"note":"チーズ抜き"}]
        """# : #"[{"itemId":"line","productId":"latte","name":"カフェラテ","quantity":\#(quantity),"variantName":"L","amount":\#(quantity * 550),"options":["HOT"]\#(memo)}\#(tea)]"#
        func order() -> String {
            if arguments.contains("--cancelled-history") {
                return #"""
                {"orderId":"placed","orderNumber":"007","status":"cancelled","paymentStatus":"refunded",
                 "channel":"staff","tableNumber":"B2","customerName":"テスト 花子","storeId":"cafe",
                 "totalAmount":500,"discountAmount":50,"counterDiscountName":"ランチ割引",
                 "placedAt":"2026-12-01T10:12:34+09:00","updatedAt":"2026-12-01T10:20:00+09:00",
                 "items":\#(items),"servedItemIds":[]}
                """#
            }
            let payment = paid ? #""paid","counterPaymentMethod":"cash""# : #""unpaid""#
            return #"""
            {"orderId":"placed","orderNumber":"007","status":"\#(BoardStage.statuses[stage])","paymentStatus":\#(payment),
            "channel":"staff","storeId":"cafe","totalAmount":\#(amount),"discountAmount":\#(discount),
            "placedAt":"\#(Japan.day())T10:12:34+09:00","items":\#(items),"tableNumber":\#(pasta ? encode("3") : "null"),
            "servedItemIds":\#(encode(position.servedItemIds)),"servingParts":\#(encode(position.servingParts))}
            """#
        }
        switch path {
        case "/v1/field/agent/sessions": return #"{"session_id":"test"}"#
        case "/v1/field/agent/sessions/test/execute":
            return #"""
            data: {"type":"say","text":"注文を確認します。"}

            data: {"type":"tool_call_pending","tool_id":"search","tool_name":"field_search_operations","args":{"query":"注文"}}

            data: {"type":"field_tool","tool_id":"search","tool_name":"field_search_operations","args":{"query":"注文"},"state":"done"}

            data: {"type":"tool_call_pending","tool_id":"orders","tool_name":"field_execute_operation"}

            data: {"type":"field_tool","tool_id":"orders","tool_name":"field_execute_operation","operation":{"summary":"今日の注文を取得","method":"GET"},"state":"done"}

            data: {"type":"attempt_completion","result":"## 今日の注文\n\n|メニュー|点数|\n|:---|---:|\n|カフェラテ|3|\n|紅茶|2|\n\n- 合計 **5 点**\n- 未提供 **1 点**\n\n> 紅茶が 1 点、準備中です。"}

            data: {"type":"done"}


            """#
        case "/v1/order-stores" where arguments.contains("--several-stores"):
            return #"[{"id":"cafe","name":"本店"},{"id":"west","name":"西口店"},{"id":"east","name":"東口店"}]"#
        case "/v1/order-stores": return #"[{"id":"cafe","name":"本店"}]"#
        case "/v1/menu", "/v1/menu/items": return #"{"items":\#(menu),"categories":\#(categories)}"#
        case "/v1/menu/categories": return #"{"categories":\#(categories)}"#
        case "/v1/menu/discounts":
            let shop = request.url?.query == "store_id=cafe" ? "cafe" : ""
            return #"""
            {"storeId":"\#(shop)","rules":[{"id":"d","revision":1,"name":"ドリンク割","active":true,
            "scope":"category","targets":["drink"],"excludedProducts":[],"minimumYen":500,"kind":"percent","value":10}],
            "products":\#(menu),"categories":\#(categories),"variants":[]}
            """#
        case "/v1/menu/selections/latte":
            return #"""
            {"variants":[{"id":"small","name":"S","priceDelta":0},{"id":"large","name":"L","priceDelta":70}],
             "optionGroups":[{"id":"temp","name":"温度","selectionType":"single","required":true,"minSelect":1,"maxSelect":1,
             "options":[{"id":"hot","name":"HOT","priceDelta":0},{"id":"ice","name":"ICE","priceDelta":0}]}]}
            """#
        case "/v1/menu/selections/tea": return #"{"variants":[],"optionGroups":[]}"#
        case "/v1/menu/recommendations" where arguments.contains("--suggestions"):
            return #"{"items":[{"id":"tea"},{"id":"pudding"}]}"#
        case "/v1/menu/products/tea/availability": return #"{"soldOut":false}"#
        case "/v1/menu/items/tea/variants" where arguments.contains("--partial-menu") && !failedVariantLoad:
            failedVariantLoad = true
            return nil
        case "/v1/menu/items/tea/variants":
            return #"[{"id":"size","name":"大きめ","code":"L","status":"ACTIVE","unitAmount":500}]"#
        case "/v1/menu/items/tea/selections":
            return #"[{"id":"temp","name":"温度","selectionType":"single","minSelect":1,"maxSelect":1,"options":[{"name":"HOT","priceDelta":0},{"name":"ICE","priceDelta":0}]}]"#
        case "/v1/menu/recommendations", "/v1/menu/option-presets": return #"{"items":[]}"#
        case "/v1/menu/items/latte/variants", "/v1/menu/items/latte/selections",
             "/v1/menu/items/pd_pasta/variants", "/v1/menu/items/pd_pasta/selections": return "[]"
        case "/v1/menu/items/pd_pasta" where request.httpMethod == "PATCH" && !savedPasta:
            savedPasta = true
            return #"{"id":"pd_pasta","name":"ボロネーゼ","price":1280,"category":"食事","published":true,"orderable":true}"#
        case "/v1/order-board":
            if request.httpMethod == "PUT" {
                if arguments.contains("--fail-serving-save") && !failedServingSave {
                    failedServingSave = true
                    return nil
                }
                guard let update = decode(BoardSettings.Update.self, from: request),
                      update.expectedRevision == board.revision else { return nil }
                board.stages = update.stages
                board.summaryItems = update.summaryItems
                board.servingChecklists = update.servingChecklists
                board.revision += 1
            }
            return encode(board)
        case "/v1/orders" where request.httpMethod == "POST":
            guard !placed else { return nil }
            placed = true
            return order()
        case "/v1/orders" where arguments.contains("--table-orders"):
            return #"""
            {"orders":[
              {"orderId":"original","orderNumber":"010","status":"preparing","paymentStatus":"unpaid",
               "channel":"self","tableNumber":"A1","storeId":"cafe","totalAmount":480,"guestCount":2,
               "placedAt":"\#(Japan.day())T10:05:00+09:00","servedItemIds":[],
               "items":[{"itemId":"first","productId":"latte","name":"カフェラテ","quantity":1,"amount":480,"options":["HOT"]}]},
              {"orderId":"extra","orderNumber":"011","status":"placed","paymentStatus":"unpaid",
               "channel":"self","tableNumber":"A1","storeId":"cafe","totalAmount":400,
               "placedAt":"\#(Japan.day())T10:12:00+09:00","servedItemIds":[],
               "items":[{"itemId":"second","productId":"tea","name":"紅茶","quantity":1,"amount":400,"options":[]}]},
              {"orderId":"separate","orderNumber":"012","status":"picked_up","paymentStatus":"paid",
               "channel":"staff","tableNumber":"A1","storeId":"cafe","totalAmount":450,"counterPaymentMethod":"card",
               "placedAt":"\#(Japan.day())T10:14:00+09:00","servedItemIds":["third"],
               "items":[{"itemId":"third","productId":"pudding","name":"プリン","quantity":1,"amount":450,"options":[]}]}
            ]}
            """#
        case "/v1/orders" where SimulatorCafe.holdChecks:
            return #"""
            {"orders":[{"orderId":"slow","orderNumber":"008","status":"placed","paymentStatus":"unpaid",
            "channel":"staff","storeId":"cafe","totalAmount":950,"placedAt":"\#(Japan.day())T10:12:34+09:00",
            "items":[{"itemId":"a","productId":"latte","name":"カフェラテ","quantity":1,"amount":550,"options":[]},
                     {"itemId":"b","productId":"tea","name":"紅茶","quantity":1,"amount":400,"options":[]}],
            "servedItemIds":[]}]}
            """#
        case "/v1/orders": return #"{"orders":[\#(placed ? order() : "")]}"#
        case "/v1/counter/day" where arguments.contains("--table-orders"):
            return #"{"orderCount":3,"guestCount":2,"orderTotal":1330000000,"byMethod":{"card":{"net":450000000}}}"#
        case "/v1/counter/day" where SimulatorCafe.holdChecks:
            return #"{"orderCount":1,"guestCount":0,"orderTotal":950000000}"#
        case "/v1/counter/day":
            return #"{"orderCount":\#(placed ? 1 : 0),"guestCount":0,"orderTotal":\#(placed ? amount * 1_000_000 : 0)}"#
        case "/v1/orders/placed": return order()
        case "/v1/orders/placed/counter":
            return #"""
            {"version":1,"total":\#(amount * 1_000_000),"discount":\#(discount * 1_000_000),
            "storeId":"cafe","status":"\#(stageName)","paymentStatus":"\#(status)","items":\#(items)}
            """#
        case "/v1/orders/placed/counter-payment": paid = true; return "{}"
        case "/v1/orders/placed/counter-payment-void": paid = false; return "{}"
        case "/v1/orders/placed/counter-discount": discount = 50; return "{}"
        case "/v1/orders/placed/amend":
            if startsWithMemo { addedTea = true }
            else { quantity = 2 }
            return "{}"
        case "/v1/orders/placed/board-served":
            guard let mark = decode(ServingMark.self, from: request), mark.itemId == "line" else { return nil }
            if let parts = position.servingParts?["line"] {
                guard let id = mark.partId, parts.contains(where: { $0.id == id }) else { return nil }
                started = started ?? board.servingChecklists?["pd_pasta"]
                if mark.served { checks.insert(id) } else { checks.remove(id) }
            } else {
                served = mark.served
            }
            return encode(position)
        case "/v1/orders/placed/board-advance":
            if pasta && stage == 3 && position.servedItemIds.isEmpty { return nil }
            stage = min(stage + 1, 4)
            return order()
        case "/v1/orders/placed/board-back": stage = max(stage - 1, 0); return order()
        case "/v1/customers":
            return #"{"customers":[{"customerId":"example","name":"テスト 花子","visitCount":1,"totalAmount":400,"dogs":[]}]}"#
        case "/v1/customers/example":
            return #"{"customerId":"example","name":"テスト 花子","visitCount":1,"totalAmount":400,"dogs":[],"receptions":[]}"#
        default: return nil
        }
    }
}
#endif
