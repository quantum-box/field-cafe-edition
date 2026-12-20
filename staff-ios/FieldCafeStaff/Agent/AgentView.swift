import SwiftUI
import UniformTypeIdentifiers

@MainActor
final class AgentChat: ObservableObject {
    struct Operation: Equatable, Identifiable {
        let id: UUID
        let label: String
        let succeeded: Bool?
    }

    struct Message: Identifiable {
        enum Kind: Equatable { case user, reply(String), tool(String, Bool?), summary([Operation]), notice }
        let id = UUID()
        var kind: Kind
        var text: String
    }

    @Published var draft = ""
    @Published var parts: [Attachment] = []
    @Published private(set) var messages: [Message] = []
    @Published private(set) var working = false
    @Published var error: String?
    private let client: CafeClient
    private var files: [AgentFile] = []
    private var conversation: String?
    private var operation: Task<Void, Never>?
    private var turn = UUID()

    init(client: CafeClient) { self.client = client }

    func reset() {
        stop()
        conversation = nil
        files = []
        messages = []
        parts = []
        draft = ""
        error = nil
    }

    func stop() {
        guard working else { return }
        turn = UUID()
        operation?.cancel()
        working = false
        foldOperations()
        messages.append(Message(kind: .notice, text: "応答の受信を停止しました。"))
    }

    func send() {
        guard !working && (!draft.trimmed.isEmpty || !parts.isEmpty) else { return }
        let question = draft.trimmed
        let selected = parts
        let userText = ([question] + parts.map { "📎 " + $0.name }).filter { !$0.isEmpty }.joined(separator: "\n")
        messages.append(Message(kind: .user, text: userText))
        let id = UUID()
        turn = id
        draft = ""
        parts = []
        working = true
        error = nil
        operation = Task { [weak self] in
            guard let self else { return }
            defer {
                if self.turn == id {
                    self.foldOperations()
                    self.working = false
                }
            }
            do {
                if self.conversation == nil {
                    let started = try await self.client.startAgent()
                    try Task.checkCancellation()
                    self.conversation = started
                }
                guard let conversation = self.conversation else { return }
                var uploads: [(AgentFile, Attachment)] = []
                for item in selected {
                    try Task.checkCancellation()
                    let uploaded = try await self.client.uploadAttachment(item)
                    uploads.append((uploaded, item))
                }
                try Task.checkCancellation()
                let body = try AgentRequest(text: question, previous: self.files, uploads: uploads)
                self.files = body.files
                try await self.client.execute(body, conversation: conversation) { event in
                    if self.turn == id { self.receive(event) }
                }
            } catch {
                if self.turn == id, !Task.isCancelled {
                    self.messages.append(Message(kind: .notice, text: message(for: error)))
                }
            }
        }
    }

    // A turn can contain commentary before tools run and then a separate final answer.
    static func completionText(_ result: String?, after messages: [Message]) -> String? {
        guard let result = result?.nonBlank else { return nil }
        let start = messages.lastIndex { $0.kind == .user }.map { $0 + 1 } ?? 0
        var shown = ""
        for message in messages[start...] {
            if case .reply = message.kind { shown += message.text }
        }
        return shown.contains(result) ? nil : result
    }

    /// Fold only this request's tool calls, keeping the preamble and final answer in their original order.
    func foldOperations() {
        let start = messages.lastIndex { $0.kind == .user }.map { $0 + 1 } ?? 0
        var entries: [Operation] = []
        var position: Int?
        var visible: [Message] = []
        for message in messages[start...] {
            if case .tool(_, let succeeded) = message.kind {
                if position == nil { position = visible.count }
                entries.append(Operation(id: message.id, label: message.text, succeeded: succeeded))
            } else { visible.append(message) }
        }
        guard let position else { return }
        let failed = entries.filter { $0.succeeded == false }.count
        let unfinished = entries.filter { $0.succeeded == nil }.count
        var summary = "\(entries.count) 件の操作"
        if failed > 0 { summary += "（\(failed) 件失敗）" }
        if unfinished > 0 { summary += "（\(unfinished) 件未確認）" }
        visible.insert(Message(kind: .summary(entries), text: summary), at: position)
        messages.replaceSubrange(start..., with: visible)
    }

    func receive(_ event: AgentEvent) {
        switch event.type {
        case "assistant", "say", "ask":
            guard let text = event.text, !text.isEmpty else { return }
            let kind = Message.Kind.reply(event.type)
            if messages.last?.kind == kind { messages[messages.count - 1].text += text }
            else { messages.append(Message(kind: kind, text: text)) }
        case "tool_call_pending":
            messages.append(Message(kind: .tool(event.tool_id ?? "", nil), text: event.toolLabel))
        case "field_tool":
            let id = event.tool_id ?? ""
            let result = Message.Kind.tool(id, event.state != "error")
            if let index = messages.lastIndex(where: { $0.kind == .tool(id, nil) }) {
                messages[index].kind = result
                if event.toolLabel != "Field の操作" { messages[index].text = event.toolLabel }
            } else { messages.append(Message(kind: result, text: event.toolLabel)) }
        case "attempt_completion":
            if let result = Self.completionText(event.result, after: messages) {
                messages.append(Message(kind: .reply(event.type), text: result))
            }
        default: break
        }
    }
}

struct AgentView: View {
    @EnvironmentObject private var chat: AgentChat
    @State private var photo: PhotoSource?
    @State private var pickingFile = false
    @State private var clear = false

    var body: some View {
        ScrollViewReader { scroll in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 16) {
                    if chat.messages.isEmpty {
                        EmptyState(icon: "sparkles", title: "Field Agent", detail: "注文やメニューについて質問できます。")
                        if chat.draft.isEmpty && chat.parts.isEmpty {
                            ForEach(["今日の注文状況を教えて", "売れ筋のメニューをまとめて", "取引先は何件ある？",
                                     "今月の請求書で未入金のものを教えて", "最近の受注を 5 件見せて"], id: \.self) { sample in
                                Button { chat.draft = sample; chat.send() } label: {
                                    Label(sample, systemImage: "paperplane")
                                }.buttonStyle(.bordered).accessibilityHint("この質問を送信")
                            }
                        }
                    }
                    ForEach(chat.messages) { message in row(message) }
                    if chat.working { ProgressView("考えています…").controlSize(.small) }
                    Color.clear.frame(height: 1).id("end")
                }.padding()
            }
            .onChange(of: chat.messages.last?.text) { _ in scroll.scrollTo("end", anchor: .bottom) }
        }
        .safeAreaInset(edge: .bottom) { composer }
        .toolbar {
            ToolbarItem(placement: .navigationBarTrailing) {
                Button { clear = true } label: { Image(systemName: "square.and.pencil") }
                    .accessibilityLabel("新しい会話")
                    .confirmationDialog("現在の会話を閉じますか？", isPresented: $clear, titleVisibility: .visible) {
                        Button("新しい会話を始める") { chat.reset() }
                        Button("キャンセル", role: .cancel) {}
                    }
            }
        }
        .sheet(item: $photo) { source in
            PhotoPicker(source: source, selectionLimit: max(1, Attachment.selectionLimit - chat.parts.count)) { result in
                do {
                    let sequence = (1...Attachment.selectionLimit).first { number in
                        !chat.parts.contains { $0.name == "写真\(number).jpg" }
                    }
                    guard let sequence, chat.parts.count < Attachment.selectionLimit else { return }
                    chat.parts.append(Attachment(name: "写真\(sequence).jpg", contentType: "image/jpeg", bytes: try result.get()))
                    chat.error = nil
                }
                catch { chat.error = message(for: error) }
            }
        }
        .fileImporter(isPresented: $pickingFile, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            do {
                let urls = try result.get()
                guard urls.count + chat.parts.count <= Attachment.selectionLimit else {
                    throw CafeError.input("一度に添付できるのは \(Attachment.selectionLimit) 件までです。")
                }
                let picked = try urls.map(Attachment.read)
                chat.parts.append(contentsOf: picked)
                chat.error = nil
            } catch { chat.error = message(for: error) }
        }
    }

    @ViewBuilder private func row(_ message: AgentChat.Message) -> some View {
        switch message.kind {
        case .user:
            Text(message.text).textSelection(.enabled)
                .padding(12).background(Color(uiColor: .secondarySystemBackground), in: RoundedRectangle(cornerRadius: 14))
                .frame(maxWidth: .infinity, alignment: .trailing)
        case .reply:
            AgentReply(text: message.text).equatable()
        case .tool(_, let ok):
            operation(message.text, icon: ok == nil ? "ellipsis.circle" : ok == true ? "checkmark.circle" : "xmark.circle")
        case .summary(let entries):
            DisclosureGroup {
                ForEach(entries) { entry in
                    let state = entry.succeeded
                    operation(entry.label, icon: state == nil ? "questionmark.circle" : state == true ? "checkmark.circle" : "xmark.circle")
                        .accessibilityValue(state == nil ? "未確認" : state == true ? "完了" : "失敗")
                        .padding(.vertical, 4)
                }
            } label: {
                Text(message.text).font(.subheadline.weight(.medium)).frame(minHeight: 36)
            }
        case .notice:
            Text(message.text).font(.subheadline).foregroundStyle(.secondary)
        }
    }

    private func operation(_ text: String, icon: String) -> some View {
        Label(text, systemImage: icon).font(.subheadline).foregroundStyle(.secondary)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var composer: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let error = chat.error { Notice(error) }
            if !chat.parts.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack {
                        ForEach(chat.parts) { file in
                            Button { chat.parts.removeAll { $0.id == file.id } } label: {
                                Label(file.name, systemImage: "xmark.circle")
                            }.buttonStyle(.bordered)
                        }
                    }
                }
            }
            HStack(spacing: 8) {
                Menu {
                    Button { photo = .library } label: { Label("写真を選ぶ", systemImage: "photo") }
                    if UIImagePickerController.isSourceTypeAvailable(.camera) {
                        Button { photo = .camera } label: { Label("写真を撮る", systemImage: "camera") }
                    }
                    Button { pickingFile = true } label: { Label("ファイルを選ぶ", systemImage: "folder") }
                } label: { Image(systemName: "paperclip").font(.title3).frame(width: 44, height: 44) }
                .accessibilityLabel("添付").disabled(chat.parts.count >= Attachment.selectionLimit)
                if #available(iOS 16, *) {
                    TextField("メッセージ", text: $chat.draft, axis: .vertical).lineLimit(1...5).textFieldStyle(.roundedBorder)
                        .submitLabel(.send).onSubmit { chat.send() }
                } else {
                    TextField("メッセージ", text: $chat.draft).textFieldStyle(.roundedBorder)
                        .submitLabel(.send).onSubmit { chat.send() }
                }
                if chat.working {
                    Button { chat.stop() } label: { Image(systemName: "stop.circle.fill").font(.title).frame(width: 44, height: 44) }
                        .accessibilityLabel("停止")
                } else {
                    Button { chat.send() } label: { Image(systemName: "arrow.up.circle.fill").font(.title).frame(width: 44, height: 44) }
                        .keyboardShortcut(.return, modifiers: .command)
                        .accessibilityLabel("送信").disabled(chat.draft.trimmed.isEmpty && chat.parts.isEmpty)
                }
            }
        }.padding(10).background(.regularMaterial)
    }
}
