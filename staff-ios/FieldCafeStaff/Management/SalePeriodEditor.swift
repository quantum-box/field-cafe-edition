import SwiftUI

extension SaleWindow {
    mutating func startToday(_ now: Date = Date()) {
        start = Japan.calendar.startOfDay(for: now)
    }

    mutating func throughMonthEnd(_ now: Date = Date()) {
        if let month = Japan.calendar.dateInterval(of: .month, for: now) {
            lastDay = Japan.calendar.date(byAdding: .day, value: -1, to: month.end)
        }
    }

    /// A yearless end date may be in the next year, including a leap day.
    init(from: String, through: String, today: Date = Date()) throws {
        self.init()
        let calendar = Japan.calendar
        func day(_ raw: String, label: String, start: Date? = nil) throws -> Date? {
            guard let raw = raw.nonBlank else { return nil }
            let normalized = raw.precomposedStringWithCompatibilityMapping
            let text = normalized.hasSuffix("日") ? String(normalized.dropLast()) : normalized
            let parts = text.components(separatedBy: CharacterSet(charactersIn: "/-.年月")).map(\.trimmed)
            let invalid = CafeError.input("\(label)は「12/20」または「2026/12/20」のように入力してください。")
            guard (2...3).contains(parts.count), parts.allSatisfy({ !$0.isEmpty && $0.allSatisfy(\.isNumber) }),
                  let month = Int(parts[parts.count - 2]), (1...12).contains(month),
                  let day = Int(parts[parts.count - 1]), (1...31).contains(day) else { throw invalid }
            let initialYear = calendar.component(.year, from: start ?? today)
            let years = parts.count == 3 ? [Int(parts[0]) ?? 0] : start == nil ? [initialYear] : [initialYear, initialYear + 1]
            for year in years where (1...9999).contains(year) {
                let components = DateComponents(year: year, month: month, day: day)
                guard components.isValidDate(in: calendar), let date = calendar.date(from: components) else { continue }
                if let start, date < start {
                    if parts.count == 3 { throw CafeError.input("販売終了日が開始日より前です。") }
                    continue
                }
                return date
            }
            throw invalid
        }
        start = try day(from, label: "販売開始日")
        lastDay = try day(through, label: "販売終了日", start: start)
    }
}

struct SalePeriodEditor: View {
    @Binding var sale: SaleWindow
    @State private var typing = false

    var body: some View {
        Section {
            day("販売開始日", value: $sale.start)
            day("販売終了日", value: $sale.lastDay)
            HStack {
                Button("今日から") { sale.startToday() }
                Spacer()
                Button("今月末まで") { sale.throughMonthEnd() }
                Spacer()
                Button("期間なし") { sale = SaleWindow() }
            }.buttonStyle(.borderless).font(.subheadline).frame(minHeight: 40)
            Button { typing = true } label: { Label("日付を入力", systemImage: "keyboard") }
                .sheet(isPresented: $typing) { SaleDateEntry(sale: $sale) }
        } header: { Text("販売期間") }
        footer: { Text("日本時間で開始日の 0 時から終了日の終わりまで販売します。日付を指定しない場合は制限しません。") }
    }

    private func day(_ label: String, value: Binding<Date?>) -> some View {
        HStack {
            Text(label)
            Spacer()
            if value.wrappedValue != nil {
                DatePicker(label, selection: Binding(get: { value.wrappedValue ?? Date() },
                                                     set: { value.wrappedValue = Japan.calendar.startOfDay(for: $0) }),
                           displayedComponents: .date)
                    .labelsHidden()
            }
            Toggle(label, isOn: Binding(
                get: { value.wrappedValue != nil },
                set: { value.wrappedValue = $0 ? Japan.calendar.startOfDay(for: Date()) : nil }
            )).labelsHidden().fixedSize()
        }
    }
}

private struct SaleDateEntry: View {
    @Binding var sale: SaleWindow
    @Environment(\.dismiss) private var dismiss
    @State private var start: String
    @State private var end: String
    @State private var error: String?

    init(sale: Binding<SaleWindow>) {
        _sale = sale
        _start = State(initialValue: sale.wrappedValue.start.map(Japan.day) ?? "")
        _end = State(initialValue: sale.wrappedValue.lastDay.map(Japan.day) ?? "")
    }

    var body: some View {
        StaffNavigation {
            Form {
                Section {
                    TextField("販売開始日（例　12/20）", text: $start)
                    TextField("販売終了日（例　1/10）", text: $end)
                } footer: {
                    Text("空欄は期間の制限なしです。年を省いた場合、開始日は今年、開始日より前の終了日は翌年になります。")
                }
                if let error { Notice(error) }
            }
            .navigationTitle("日付を入力").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { CancelButton() }
                ToolbarItem(placement: .confirmationAction) {
                    Button("反映") {
                        do {
                            sale = try SaleWindow(from: start, through: end)
                            dismiss()
                        } catch { self.error = message(for: error) }
                    }
                }
            }
        }
    }
}
