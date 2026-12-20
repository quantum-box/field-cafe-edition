import SwiftUI

struct ServingLines: View {
    @EnvironmentObject private var board: LiveBoard
    let order: Order
    let item: Order.Item
    let showAmount: Bool

    var body: some View {
        let enabled = order.canCheck(item, completing: board.completing(order.id))
        VStack(alignment: .leading, spacing: 0) {
            ForEach(order.parts(for: item)) { part in
                Button {
                    board.toggle(item, on: order, partID: part.id)
                } label: {
                    HStack(alignment: .firstTextBaseline, spacing: 10) {
                        Image(systemName: part.served ? "checkmark.square.fill" : "square")
                            .font(.title2)
                            .foregroundStyle(part.served ? Color.secondary : Color.accentColor)
                        Text(part.title(for: item))
                            .font(part.isMain ? .body.weight(.semibold) : .body)
                            .foregroundStyle(part.served ? Color.secondary : Color.primary)
                            .multilineTextAlignment(.leading)
                        Spacer(minLength: 0)
                        if part.isMain, let progress = order.progress(for: item) {
                            Text("\(progress) 提供済み")
                                .font(.footnote.weight(.semibold)).monospacedDigit()
                                .fixedSize(horizontal: true, vertical: false)
                        }
                    }
                    .padding(.leading, part.isMain ? 0 : 24)
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(ServingButtonStyle())
                .disabled(!enabled)
                .accessibilityIdentifier("serve.\(item.itemId).\(part.id)")
                .accessibilityValue(part.served ? "提供済み" : "未提供")
                .accessibilityHint(enabled ? (part.served ? "提供済みを取り消す" : "提供済みにする") : "")
            }
            let options = order.remainingOptions(for: item)
            if !options.isEmpty || showAmount {
                HStack(alignment: .firstTextBaseline) {
                    if !options.isEmpty { Text("＋ " + options.joined(separator: " / ")) }
                    Spacer()
                    if showAmount { Text(yen(item.amount)) }
                }
                .padding(.leading, 34).padding(.bottom, 4)
                .font(.subheadline).foregroundStyle(.secondary)
            }
        }
    }
}

/// Completed dishes already use the secondary label color. Keep that contrast in history.
private struct ServingButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.opacity(configuration.isPressed ? 0.6 : 1)
    }
}
