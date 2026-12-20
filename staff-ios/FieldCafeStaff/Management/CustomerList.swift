import SwiftUI

struct Customer: Codable, Identifiable {
    struct Dog: Codable {
        let name: String
        let breed: String
        let ageYears: Int?

        var details: String {
            let age = ageYears.map { "\($0) 歳" } ?? "年齢未入力"
            return [breed, age].filter { !$0.isEmpty }.joined(separator: "・")
        }
    }
    struct Reception: Codable {
        let receptionNumber: String
        let businessDate: String
        let totalAmount: Int
    }
    let customerId: String
    let name: String
    let nameKana: String?
    let phone: String?
    let email: String?
    let visitCount: Int
    let lastVisitedAt: String?
    let totalAmount: Int
    let dogs: [Dog]
    let receptions: [Reception]?

    var id: String { customerId }
    var displayName: String { name.nonBlank.flatMap { $0 == id ? nil : $0 } ?? "名称未設定" }
    var subtitle: String { [nameKana, phone].compactMap { $0?.nonBlank }.joined(separator: " · ") }
}

struct CustomerList: View {
    let client: CafeClient
    @State private var customers: [Customer] = []
    @State private var query = ""
    @State private var loading = true
    @State private var error: String?
    @State private var request = UUID()

    var body: some View {
        List {
            if let error { Notice(error) { Task { await load() } } }
            if loading { ProgressView().frame(maxWidth: .infinity).listRowSeparator(.hidden) }
            else if customers.isEmpty && error == nil {
                EmptyState(icon: "person.2", title: "該当する顧客がいません").listRowSeparator(.hidden)
            }
            ForEach(customers) { customer in
                NavigationLink {
                    CustomerDetail(client: client, customer: customer)
                } label: {
                    HStack(spacing: 12) {
                        Text(String(customer.displayName.prefix(1))).font(.headline)
                            .frame(width: 42, height: 42).background(Color(uiColor: .secondarySystemFill), in: Circle())
                            .accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 4) {
                            Text(customer.displayName).font(.body.weight(.medium))
                            if !customer.subtitle.isEmpty {
                                Text(customer.subtitle).font(.subheadline).foregroundStyle(.secondary)
                            }
                        }
                    }.padding(.vertical, 4)
                }
            }
            if customers.count >= 100 {
                Text("先頭の 100 件を表示しています。検索で絞り込めます。").font(.footnote).foregroundStyle(.secondary)
            }
        }
        .listStyle(.plain)
        .searchable(text: $query, prompt: "名前・電話番号で検索")
        .refreshable { await load() }
        .task(id: query) {
            if !query.isEmpty {
                do { try await Task.sleep(nanoseconds: 300_000_000) } catch { return }
            }
            await load()
        }
    }

    private func load() async {
        struct Records: Decodable { let customers: [Customer] }
        let current = UUID()
        request = current
        loading = true
        defer { if current == request { loading = false } }
        var parameters = [URLQueryItem(name: "limit", value: "100")]
        if let value = query.nonBlank { parameters.append(.init(name: "query", value: value)) }
        else if let first: [Customer] = client.session.cache.read("customers", for: client.tenant) {
            customers = first
        }
        do {
            let records: Records = try await client.get("/v1/customers", query: parameters)
            guard request == current, !Task.isCancelled else { return }
            customers = records.customers
            if query.trimmed.isEmpty { client.session.cache.write(customers, key: "customers", for: client.tenant) }
            error = nil
        } catch {
            if current == request && !Task.isCancelled {
                if !query.trimmed.isEmpty { customers = [] }
                self.error = message(for: error)
            }
        }
    }
}

private struct CustomerDetail: View {
    let client: CafeClient
    let customer: Customer
    @State private var details: Customer?
    @State private var error: String?

    var body: some View {
        let current = details ?? customer
        List {
            if let error { Notice(error) { Task { await load() } } }
            Section("顧客情報") {
                ValueRow("名前", current.displayName)
                if let kana = current.nameKana?.nonBlank { ValueRow("フリガナ", kana) }
                if let phone = current.phone?.nonBlank { ValueRow("電話", phone) }
                if let email = current.email?.nonBlank { ValueRow("メール", email) }
                ValueRow("来店回数", "\(current.visitCount) 回")
                if let visited = current.lastVisitedAt.flatMap(Japan.date) { ValueRow("最終来店", Japan.timestamp(visited)) }
                ValueRow("合計", yen(current.totalAmount))
            }
            if !current.dogs.isEmpty {
                Section("愛犬") {
                    ForEach(current.dogs.indices, id: \.self) { index in
                        let dog = current.dogs[index]
                        ValueRow(dog.name, dog.details)
                    }
                }
            }
            if let visits = current.receptions, !visits.isEmpty {
                Section("来場履歴") {
                    ForEach(visits.indices, id: \.self) { index in
                        let visit = visits[index]
                        ValueRow(visit.businessDate + "　" + visit.receptionNumber, yen(visit.totalAmount))
                    }
                }
            }
        }
        .navigationTitle("顧客詳細")
        .task { await load() }
        .refreshable { await load() }
    }

    private func load() async {
        do {
            details = try await client.get("/v1/customers/\(customer.id)")
            error = nil
        } catch { if !Task.isCancelled { self.error = message(for: error) } }
    }
}
