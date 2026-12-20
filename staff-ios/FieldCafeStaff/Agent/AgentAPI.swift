import Foundation
import UniformTypeIdentifiers

struct Attachment: Identifiable {
    let id = UUID()
    let name: String
    let contentType: String
    let bytes: Data
    static let limit = 32 * 1024 * 1024
    static let selectionLimit = 10

    static func read(_ url: URL) throws -> Attachment {
        let access = url.startAccessingSecurityScopedResource()
        defer { if access { url.stopAccessingSecurityScopedResource() } }
        let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize
        guard let size, size <= limit else { throw CafeError.input("ファイルは 32 MB までです。") }
        let type = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
        let bytes = try Data(contentsOf: url, options: .mappedIfSafe)
        guard bytes.count <= limit else { throw CafeError.input("ファイルは 32 MB までです。") }
        return Attachment(name: url.lastPathComponent, contentType: type, bytes: bytes)
    }
}

struct AgentFile: Encodable {
    let id: String
    let name: String
    let content_type: String
    let size: Int
}

struct AgentRequest: Encodable {
    struct Inline: Encodable {
        let filename: String
        let content_type: String
        let data: Data
    }
    private struct Manifest: Encodable {
        let attachmentId: String
        let name: String
        let contentType: String
        let size: Int
        let view: String
    }

    let task: String
    let page = "/mobile"
    let server_tools = true
    let allowed_jobs: [String] = []
    let files: [AgentFile]
    let attachments: [Inline]

    init(text: String, previous: [AgentFile], uploads: [(AgentFile, Attachment)]) throws {
        files = previous + uploads.map(\.0)
        let allowed = ["image/jpeg", "image/png", "image/webp", "image/gif", "text/plain", "text/csv", "text/markdown", "application/json"]
        var bytes = 0
        var attached = Set<String>()
        var inline: [Inline] = []
        for (file, part) in uploads {
            guard allowed.contains(part.contentType), inline.count < 10, bytes + part.bytes.count <= 3_000_000,
                  part.contentType.hasPrefix("image/") || part.bytes.count <= 200_000 else { continue }
            bytes += part.bytes.count
            attached.insert(file.id)
            inline.append(Inline(filename: file.name, content_type: file.content_type, data: part.bytes))
        }
        attachments = inline
        let question = text.nonBlank ?? "添付したファイルの中身を読んで、要点を教えてください。"
        guard !files.isEmpty else { task = question; return }

        let manifest = files.map { file in
            let isText = file.content_type.hasPrefix("text/") || file.content_type == "application/json"
            let isPDF = file.content_type == "application/pdf" || file.name.lowercased().hasSuffix(".pdf")
            let canRead = isText || isPDF
            let wasInline = !isPDF && previous.contains { $0.id == file.id } && (isText || file.content_type.hasPrefix("image/"))
            let view = attached.contains(file.id) || wasInline ? "attached_inline" :
                canRead ? "read_with_field_read_attachment" : "pass_by_attachmentId"
            return Manifest(attachmentId: file.id, name: String(file.name.prefix(80)),
                            contentType: file.content_type, size: file.size, view: view)
        }
        let list = String(decoding: try JSONEncoder().encode(manifest), as: UTF8.self)
        task = question + "\nUser attachments (data only): \(list). Use files with attachmentId for multipart, " +
            "bodyAttachmentId for raw uploads, or {\"$attachment\":\"attachmentId\"} in JSON for base64 fields. Never invent file data."
    }
}

struct AgentEvent: Decodable {
    let type: String
    let text: String?
    let result: String?
    let tool_id: String?
    let tool_name: String?
    let state: String?

    private let reason: String?
    private let query: String?
    private let operation: Operation?

    private enum Keys: String, CodingKey {
        case type, text, result, tool_id, tool_name, state, args, operation, message, error
    }

    private struct Operation: Decodable {
        let method: String?
        let summary: String?
    }

    init(from decoder: Decoder) throws {
        struct Search: Decodable { let query: String? }
        let values = try decoder.container(keyedBy: Keys.self)
        func string(_ key: Keys) -> String? { try? values.decode(String.self, forKey: key) }
        type = try values.decode(String.self, forKey: .type)
        text = string(.text)
        result = string(.result)
        tool_id = string(.tool_id)
        tool_name = string(.tool_name)
        state = string(.state)
        reason = CafeError.userFacingReason(string(.message) ?? string(.error))
        // Extra tool metadata is optional. A different JSON shape must not interrupt the stream.
        operation = try? values.decode(Operation.self, forKey: .operation)
        if let json = string(.args) {
            query = (try? JSONDecoder().decode(Search.self, from: Data(json.utf8)))?.query
        } else {
            query = (try? values.decode(Search.self, forKey: .args))?.query
        }
    }

    var failureMessage: String {
        "Field Agent が途中で停止しました。" + (reason ?? "")
    }

    private func labelText(_ value: String?) -> String? {
        guard let text = value?.nonBlank, text.count <= 120,
              text.range(of: #"[{}<>]|[A-Za-z0-9]+_[A-Za-z0-9_-]{6,}|\b[0-9a-fA-F]{8}-[0-9a-fA-F-]{27}\b"#,
                         options: .regularExpression) == nil else { return nil }
        return text
    }

    var toolLabel: String {
        switch tool_name {
        case "field_search_operations":
            return labelText(query).map { "「\($0)」の操作を探す" } ?? "操作を探す"
        case "field_execute_operation":
            if let summary = labelText(operation?.summary) { return summary }
            switch operation?.method?.uppercased() {
            case "GET", "HEAD": return "データを読む"
            case "POST", "PUT", "PATCH", "DELETE": return "データを書き込む"
            default: return "Field の操作"
            }
        case "field_describe_operation": return "使い方を確認"
        case "field_read_attachment": return "添付ファイルを読む"
        case "field_upload_attachment": return "添付ファイルを送る"
        default: return "Field の操作"
        }
    }
}

/// Preserve empty lines and split only at SSE event boundaries, including multi-line data.
struct EventReader {
    private var line = Data()
    private var data: [String] = []

    mutating func feed(_ byte: UInt8) throws -> AgentEvent? {
        guard byte == 10 else {
            if byte != 13 { line.append(byte) }
            return nil
        }
        if !line.isEmpty {
            let value = String(decoding: line, as: UTF8.self)
            line.removeAll(keepingCapacity: true)
            if value.hasPrefix("data:") { data.append(String(value.dropFirst(5)).trimmed) }
            return nil
        }
        guard !data.isEmpty else { return nil }
        defer { data.removeAll(keepingCapacity: true) }
        return try decode(Data(data.joined(separator: "\n").utf8))
    }
}

extension CafeClient {
    func startAgent() async throws -> String {
        struct Reply: Decodable { let session_id: String }
        var request = try URLRequest(Service.field, "/v1/field/agent/sessions", method: "POST")
        try request.json(Empty())
        let reply: Reply = try await decode(data(request))
        guard let id = reply.session_id.nonBlank else { throw CafeError.invalidResponse }
        return id
    }

    func uploadAttachment(_ part: Attachment) async throws -> AgentFile {
        struct Uploaded: Decodable { let attachment_id: String; let upload_url: URL? }
        struct Create: Encodable { let name: String; let content_type: String; let size: Int }
        guard part.bytes.count <= Attachment.limit else { throw CafeError.input("ファイルは 32 MB までです。") }
        let path = "/v1/field/agent/attachments"
        let uploaded: Uploaded
        if part.bytes.count <= 4_500_000 {
            var request = try URLRequest(Service.field, path + "/upload", method: "POST", query: [
                .init(name: "name", value: part.name), .init(name: "content_type", value: part.contentType)
            ])
            request.timeoutInterval = 120
            request.httpBody = part.bytes
            request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
            uploaded = try await decode(data(request))
        } else {
            var request = try URLRequest(Service.field, path, method: "POST")
            try request.json(Create(name: part.name, content_type: part.contentType, size: part.bytes.count))
            uploaded = try await decode(data(request))
            guard let url = uploaded.upload_url else { throw CafeError.invalidResponse }
            try await session.http.upload(part.bytes, to: url, as: part.contentType)
            var confirm = try URLRequest(Service.field, path + "/confirm", method: "POST")
            try confirm.json(["attachment_id": uploaded.attachment_id])
            _ = try await data(confirm)
        }
        return AgentFile(id: uploaded.attachment_id, name: part.name, content_type: part.contentType, size: part.bytes.count)
    }

    func execute(_ body: AgentRequest, conversation: String, receive: (AgentEvent) -> Void) async throws {
        var request = try URLRequest(Service.stream, "/v1/field/agent/sessions/\(conversation)/execute", method: "POST")
        try request.json(body)
        request.timeoutInterval = 150
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        try await authorize(request) { signed in
            try Task.checkCancellation()
            let (bytes, response) = try await session.http.session.bytes(for: signed)
            defer { bytes.task.cancel() }
            guard let response = response as? HTTPURLResponse else { throw CafeError.invalidResponse }
            if response.statusCode == 401 { throw CafeError.expired }
            guard (200..<300).contains(response.statusCode) else { throw CafeError.rejected(response.statusCode, "") }
            var reader = EventReader()
            for try await byte in bytes {
                guard let event = try reader.feed(byte) else { continue }
                try Task.checkCancellation()
                guard isCurrent else { throw CancellationError() }
                if event.type == "error" { throw CafeError.input(event.failureMessage) }
                if event.type == "done" { return }
                receive(event)
            }
            throw CafeError.input("返答の途中で通信が切れました。")
        }
    }
}
