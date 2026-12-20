import SwiftUI

/// A searchable, single-selection sheet for stores and menu settings.
struct SearchPicker<Item: Identifiable>: View {
    let items: [Item]
    let prompt: String
    let name: KeyPath<Item, String>
    var detail: (Item) -> String = { _ in "" }
    var selected: Item.ID?
    let pick: (Item) -> Void
    @State private var query = ""
    @FocusState private var focused: Bool

    var body: some View {
        let filtered = items.filter { item in
            query.isEmpty || MenuSearch(item[keyPath: name] + " " + detail(item)).matches(query)
        }
        VStack(spacing: 0) {
            SearchField(query: $query, placeholder: prompt, focused: $focused)
                .padding(.horizontal).padding(.vertical, 8)
            List {
                if filtered.isEmpty {
                    EmptyState(icon: "magnifyingglass", title: "該当する項目がありません",
                               detail: "検索する言葉を変えてください。")
                        .listRowSeparator(.hidden)
                }
                ForEach(filtered) { item in
                    Button {
                        focused = false
                        pick(item)
                    } label: {
                        HStack {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(item[keyPath: name])
                                if let subtitle = detail(item).nonBlank {
                                    Text(subtitle).font(.subheadline).foregroundStyle(.secondary)
                                }
                            }
                            Spacer()
                            if selected == item.id { Image(systemName: "checkmark").foregroundStyle(.tint) }
                        }
                        .frame(minHeight: 44).contentShape(Rectangle())
                    }.buttonStyle(.plain).accessibilityAddTraits(selected == item.id ? .isSelected : [])
                }
            }.listStyle(.plain)
        }
    }
}
