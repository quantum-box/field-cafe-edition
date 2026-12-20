import Foundation

enum BoardEvent: String {
    case ready, changed, settings

    static func mutation(_ method: String, _ path: String) -> Self? {
        guard ["POST", "PUT", "DELETE"].contains(method) else { return nil }
        if path == "/v1/order-board" { return .settings }
        if path == "/v1/orders" || path.hasPrefix("/v1/orders/") { return .changed }
        return nil
    }
}

struct CreatedCard: Decodable {
    let type: String
    let storeKey: String
    let order: Order

    func resolved(in stores: [String: String]) -> Order? {
        guard type == "created", order.status == "placed", !order.items.isEmpty,
              storeKey.isEmpty || stores[storeKey] != nil else { return nil }
        var card = order
        card.storeId = stores[storeKey]
        return card
    }
}

extension CafeClient {
    private func boardRequest(_ action: String) throws -> URLRequest {
        try URLRequest(URL(string: "https://fieldcafe.txcloud.app")!, "/api/order-staff/board/" + action, method: "POST")
    }

    // A failed notification must not sign the user out or turn a successful sale into a retry.
    func boardPost(_ action: String) async throws -> Data {
        try await authorize(boardRequest(action)) { request in
            let (data, status) = try await session.http.response(request)
            guard (200..<300).contains(status) else { throw CafeError.invalidResponse }
            return data
        }
    }

    func subscribeToBoard(_ handle: (BoardEvent, Order?) -> Void) async throws {
        struct Ticket: Decodable {
            let ticket: String
            let stores: [String: String]
        }
        let result: Ticket = try await decode(boardPost("ticket-v2"))
        let url = URL(string: "wss://fieldcafe.txcloud.app/api/order-staff/board/events")!
        let socket = session.http.session.webSocketTask(with: url, protocols: [result.ticket])
        socket.maximumMessageSize = 128 * 1024
        try await withTaskCancellationHandler {
            socket.resume()
            defer { socket.cancel(with: .goingAway, reason: nil) }
            while !Task.isCancelled && isCurrent {
                let message = try await socket.receive()
                guard !Task.isCancelled, isCurrent, case let .string(text) = message else { return }
                if let event = BoardEvent(rawValue: text) {
                    handle(event, nil)
                } else {
                    let card = try? JSONDecoder().decode(CreatedCard.self, from: Data(text.utf8))
                    handle(.changed, card?.resolved(in: result.stores))
                }
            }
        } onCancel: {
            socket.cancel(with: .goingAway, reason: nil)
        }
    }
}
