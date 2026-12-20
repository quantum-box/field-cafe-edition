import SwiftUI
import UniformTypeIdentifiers

@MainActor
final class AgentChat: ObservableObject {
    struct Message: Identifiable {
        enum Kind: Equatable { case user, reply(String), tool(String, Bool?), notice }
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
            defer { if self.turn == id { self.working = false } }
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

    private func receive(_ event: AgentEvent) {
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
            if let index = messages.lastIndex(where: { $0.kind == .tool(id, nil) }) { messages[index].kind = result }
            else { messages.append(Message(kind: result, text: event.toolLabel)) }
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
                        ForEach(["今日の注文状況を教えて", "売れ筋のメニューをまとめて"], id: \.self) { sample in
                            Button(sample) { chat.draft = sample }.buttonStyle(.bordered)
                        }
                    }
                    ForEach(chat.messages) { message in row(message) }
                    if chat.working { ProgressView().controlSize(.small) }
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
            PhotoPicker(source: source) { result in
                do { chat.parts.append(Attachment(name: "写真.jpg", contentType: "image/jpeg", bytes: try result.get())) }
                catch { chat.error = message(for: error) }
            }
        }
        .fileImporter(isPresented: $pickingFile, allowedContentTypes: [.item]) { result in
            do {
                let url = try result.get()
                let access = url.startAccessingSecurityScopedResource()
                defer { if access { url.stopAccessingSecurityScopedResource() } }
                let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
                guard size <= Attachment.limit else { throw CafeError.input("ファイルは 32 MB までです。") }
                let type = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
                chat.parts.append(Attachment(name: url.lastPathComponent, contentType: type, bytes: try Data(contentsOf: url)))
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
            let formatted = try? AttributedString(markdown: message.text,
                                                  options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))
            Text(formatted ?? AttributedString(message.text)).textSelection(.enabled)
        case .tool(_, let ok):
            Label(message.text, systemImage: ok == nil ? "ellipsis.circle" : ok == true ? "checkmark.circle" : "xmark.circle")
                .font(.subheadline).foregroundStyle(.secondary)
        case .notice:
            Text(message.text).font(.subheadline).foregroundStyle(.secondary)
        }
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
                .accessibilityLabel("添付").disabled(chat.working || chat.parts.count >= 10)
                if #available(iOS 16, *) {
                    TextField("メッセージ", text: $chat.draft, axis: .vertical).lineLimit(1...5).textFieldStyle(.roundedBorder)
                } else { TextField("メッセージ", text: $chat.draft).textFieldStyle(.roundedBorder) }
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
