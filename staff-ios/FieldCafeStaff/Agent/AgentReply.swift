import SwiftUI

/// Keep Foundation's inline styles and links. SwiftUI Text alone ignores block presentation intents.
struct AgentDocument {
    struct Table {
        let id: Int
        let alignment: [PresentationIntent.TableColumn.Alignment]
        var rows: [Int: [Int: AttributedString]] = [:]
    }

    enum Block {
        case paragraph(AttributedString)
        case heading(Int, AttributedString)
        case item(depth: Int, marker: String, text: AttributedString)
        case quote(AttributedString)
        case code(String)
        case rule
        case table(Table)
    }

    let blocks: [Block]

    init(_ source: String) {
        guard let markdown = try? AttributedString(markdown: source) else {
            blocks = [.paragraph(AttributedString(source))]
            return
        }
        var result: [Block] = []
        var table: Table?
        for (intent, range) in markdown.runs[\.presentationIntent] {
            let parts = intent?.components ?? []
            var text = AttributedString(markdown[range])
            text.presentationIntent = nil
            // Preserve the agent's line breaks, including Japanese lines starting with ・.
            let breaks = text.runs[\.inlinePresentationIntent].compactMap { style, range in
                style?.contains(.softBreak) == true ? range : nil
            }
            for range in breaks.reversed() { text.replaceSubrange(range, with: AttributedString("\n")) }

            if case .tableCell(let column) = parts.first?.kind,
               let info = parts.first(where: { if case .table = $0.kind { return true }; return false }),
               case .table(let columns) = info.kind {
                if table?.id != info.identity {
                    if let table { result.append(.table(table)) }
                    table = Table(id: info.identity, alignment: columns.map(\.alignment))
                }
                var row = 0
                for part in parts {
                    if case .tableRow(let index) = part.kind { row = index }
                }
                table?.rows[row, default: [:]][column] = text
                continue
            }
            if let complete = table {
                result.append(.table(complete))
                table = nil
            }
            switch parts.first?.kind {
            case .header(let level): result.append(.heading(level, text))
            case .codeBlock: result.append(.code(String(text.characters)))
            case .thematicBreak: result.append(.rule)
            default:
                let items = parts.compactMap { part -> Int? in
                    if case .listItem(let n) = part.kind { return n }
                    return nil
                }
                if let number = items.first {
                    let ordered = parts.first { $0.kind == .orderedList || $0.kind == .unorderedList }?.kind == .orderedList
                    var marker = ordered ? "\(number)." : items.count == 1 ? "•" : "◦"
                    let prefix = String(text.characters.prefix(4)).lowercased()
                    if prefix == "[x] " || prefix == "[ ] " {
                        marker = prefix == "[x] " ? "☑" : "☐"
                        text.removeSubrange(text.startIndex..<text.characters.index(text.startIndex, offsetBy: 4))
                    }
                    result.append(.item(depth: items.count - 1, marker: marker, text: text))
                } else if parts.contains(where: { $0.kind == .blockQuote }) {
                    result.append(.quote(text))
                } else {
                    result.append(.paragraph(text))
                }
            }
        }
        if let table { result.append(.table(table)) }
        blocks = result
    }
}

struct AgentReply: View, Equatable {
    let text: String

    var body: some View {
        let blocks = AgentDocument(text).blocks
        VStack(alignment: .leading, spacing: 10) {
            ForEach(blocks.indices, id: \.self) { index in
                block(blocks[index])
            }
        }
        .textSelection(.enabled)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder private func block(_ block: AgentDocument.Block) -> some View {
        switch block {
        case .heading(let level, let text):
            Text(text).font(level == 1 ? .title2.bold() : .headline)
                .accessibilityAddTraits(.isHeader)
        case .paragraph(let text):
            Text(text)
        case .item(let depth, let marker, let text):
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(marker).foregroundStyle(.secondary)
                Text(text)
            }.padding(.leading, CGFloat(min(5, depth)) * 14)
        case .quote(let text):
            Text(text).foregroundStyle(.secondary).padding(.leading, 12)
                .overlay(alignment: .leading) { Rectangle().fill(.tertiary).frame(width: 3) }
        case .code(let code):
            ScrollView(.horizontal) {
                Text(verbatim: code).font(.system(.subheadline, design: .monospaced)).padding(10)
            }.background(Color(uiColor: .secondarySystemBackground), in: RoundedRectangle(cornerRadius: 8))
        case .rule: Divider()
        case .table(let table): AgentTable(table: table)
        }
    }
}

private struct AgentTable: View {
    let table: AgentDocument.Table
    @ScaledMetric(relativeTo: .subheadline) private var columnWidth = 120.0

    var body: some View {
        ScrollView(.horizontal) {
            VStack(spacing: 0) {
                ForEach(table.rows.keys.sorted(), id: \.self) { row in
                    HStack(alignment: .firstTextBaseline, spacing: 0) {
                        ForEach(table.alignment.indices, id: \.self) { column in
                            let alignment = table.alignment[column]
                            Text(table.rows[row]?[column] ?? AttributedString(""))
                                .font(row == 0 ? .subheadline.bold() : .subheadline)
                                .monospacedDigit()
                                .multilineTextAlignment(alignment == .right ? .trailing : alignment == .center ? .center : .leading)
                                .frame(width: columnWidth, alignment: alignment == .right ? .trailing : alignment == .center ? .center : .leading)
                                .padding(8)
                        }
                    }
                    .background(row == 0 ? Color(uiColor: .secondarySystemBackground) : .clear)
                    .accessibilityElement(children: .combine)
                    Divider()
                }
            }
        }
    }
}
