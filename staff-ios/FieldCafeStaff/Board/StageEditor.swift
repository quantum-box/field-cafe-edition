import SwiftUI

struct StageEditor: View {
    @EnvironmentObject private var board: LiveBoard
    @Environment(\.dismiss) private var dismiss
    @State private var settings = BoardSettings.defaults
    @State private var ready = false
    @State private var saving = false
    @State private var error: String?
    private let summaryLabels = ["注文数", "客数", "金額", "払い方ごとの金額"]

    var body: some View {
        Form {
            if ready {
                Section {
                    ForEach($settings.stages) { $stage in
                        VStack(alignment: .leading, spacing: 6) {
                            TextField("段階名", text: $stage.label)
                            Picker("注文の状態", selection: $stage.status) {
                                ForEach(BoardStage.defaults) { state in
                                    Text(state.label).tag(state.status)
                                }
                            }.font(.subheadline)
                        }
                    }
                    .onMove { settings.stages.move(fromOffsets: $0, toOffset: $1) }
                    .onDelete { settings.stages.remove(atOffsets: $0) }
                    Button { addStage() } label: { Label("段階を追加", systemImage: "plus") }
                        .disabled(settings.stages.count >= 10)
                } header: { Text("注文の段階") }
                footer: { Text("受付済みからお渡し済みまで、店舗で使う順に並べてください。") }

                Section("今日の集計に表示する項目") {
                    ForEach(BoardSettings.summaries.indices, id: \.self) { index in
                        let key = BoardSettings.summaries[index]
                        Toggle(summaryLabels[index], isOn: Binding(
                            get: { settings.visibleSummaries.contains(key) },
                            set: { checked in
                                var list = settings.visibleSummaries.filter { $0 != key }
                                if checked { list.append(key) }
                                settings.summaryItems = list
                            }
                        ))
                    }
                }
            } else if error == nil { ProgressView() }
            if let error {
                Notice(error)
                Button("最新の設定を読み直す") { Task { await load() } }
            }
        }
        .disabled(saving)
        .navigationTitle("注文ボードの設定")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .navigationBarTrailing) { EditButton().disabled(!ready || saving) }
            ToolbarItem(placement: .confirmationAction) {
                Button("保存") { Task { await save() } }
                    .keyboardShortcut(.return, modifiers: .command)
                    .disabled(!ready || saving)
            }
        }
        .task { await load() }
        .interactiveDismissDisabled(saving)
    }

    private func addStage() {
        let ids = Set(settings.stages.map(\.id))
        var number = 1
        while ids.contains("stage-\(number)") { number += 1 }
        let insertion = max(0, settings.stages.count - 1)
        let status = settings.stages.prefix(insertion).last?.status ?? "placed"
        settings.stages.insert(BoardStage(id: "stage-\(number)", label: "", status: status), at: insertion)
    }

    private func load() async {
        do {
            settings = try await board.client.get("/v1/order-board")
            ready = true
            error = nil
        } catch { self.error = message(for: error) }
    }

    private func save() async {
        guard !saving else { return }
        saving = true
        defer { saving = false }
        do {
            let updated: BoardSettings = try await board.client.send("PUT", "/v1/order-board", settings.validated())
            board.applySettings(updated)
            dismiss()
            await board.reload(forceTotals: true)
        } catch { self.error = message(for: error) }
    }
}
