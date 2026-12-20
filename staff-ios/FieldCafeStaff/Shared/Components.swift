import SwiftUI

extension UIKeyboardType {
    // iPad presents numberPad as a floating keypad over the form, hiding prices and intercepting taps.
    @MainActor static var staffDigits: UIKeyboardType {
        UIDevice.current.userInterfaceIdiom == .pad ? .numbersAndPunctuation : .numberPad
    }
}

struct StaffNavigation<Content: View>: View {
    @ViewBuilder let content: () -> Content
    var body: some View {
        if #available(iOS 16, *) { NavigationStack { content() } }
        else { NavigationView { content() }.navigationViewStyle(.stack) }
    }
}

struct PrimaryButton: View {
    let title: String
    var working = false
    var role: ButtonRole?
    let action: () -> Void

    init(_ title: String, working: Bool = false, role: ButtonRole? = nil, action: @escaping () -> Void) {
        self.title = title
        self.working = working
        self.role = role
        self.action = action
    }

    var body: some View {
        Button(role: role, action: action) {
            HStack {
                if working { ProgressView().tint(.white) }
                Text(title).font(.headline)
            }
            .frame(maxWidth: .infinity, minHeight: 34)
        }
        .buttonStyle(.borderedProminent)
        .buttonBorderShape(.roundedRectangle(radius: 12))
        .disabled(working)
    }
}

struct Notice: View {
    let text: String
    var retry: (() -> Void)?

    init(_ text: String, retry: (() -> Void)? = nil) {
        self.text = text
        self.retry = retry
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Label(text, systemImage: "exclamationmark.circle")
                .font(.subheadline).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true)
            if let retry { Button("もう一度試す", action: retry).buttonStyle(.bordered) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct EmptyState: View {
    let icon: String
    let title: String
    var detail: String?

    var body: some View {
        VStack(spacing: 12) {
            Image(systemName: icon).font(.largeTitle).foregroundStyle(.secondary).accessibilityHidden(true)
            Text(title).font(.headline)
            if let detail { Text(detail).foregroundStyle(.secondary).font(.subheadline) }
        }
        .multilineTextAlignment(.center)
        .padding(.vertical, 40)
        .frame(maxWidth: .infinity)
    }
}

struct ValueRow: View {
    let title: String
    let value: String

    init(_ title: String, _ value: String) {
        self.title = title
        self.value = value
    }

    var body: some View {
        HStack(alignment: .firstTextBaseline) {
            Text(title).foregroundStyle(.secondary).layoutPriority(1)
            Spacer()
            Text(value).multilineTextAlignment(.trailing)
        }.accessibilityElement(children: .combine)
    }
}

struct SearchField: View {
    @Binding var query: String
    let placeholder: String
    @FocusState.Binding var focused: Bool

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
            TextField(placeholder, text: $query)
                .focused($focused)
                .onSubmit { focused = false }
                .textInputAutocapitalization(.never).disableAutocorrection(true)
                .submitLabel(.search)
            if !query.isEmpty {
                Button {
                    focused = false
                    query = ""
                } label: {
                    Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary)
                }.accessibilityLabel("検索をクリア")
            }
        }
        .padding(.horizontal, 12)
        .frame(minHeight: 44)
        .background(Color(uiColor: .tertiarySystemFill), in: RoundedRectangle(cornerRadius: 11))
    }
}

struct CloseButton: View {
    @Environment(\.dismiss) private var dismiss
    var body: some View { Button("閉じる") { dismiss() } }
}

struct CancelButton: View {
    @Environment(\.dismiss) private var dismiss
    var body: some View { Button("キャンセル") { dismiss() } }
}

struct Thumbnail: View {
    let url: URL?
    var size: CGFloat = 48

    var body: some View {
        if let url, url.scheme == "https" {
            AsyncImage(url: url) { image in
                image.resizable().scaledToFill()
            } placeholder: {
                Color(uiColor: .secondarySystemFill)
            }
            .frame(width: size, height: size)
            .clipShape(RoundedRectangle(cornerRadius: 9))
            .accessibilityHidden(true)
        }
    }
}
