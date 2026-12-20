import SwiftUI

struct LoginView: View {
    @EnvironmentObject private var session: StaffSession
    @State private var web = WebAuthenticator()
    @State private var email = ""
    @State private var password = ""
    @State private var code = ""
    @State private var challenge: CodeChallenge?
    @State private var busy = false
    @State private var error: String?
    @State private var attempted = false

    private var ready: Bool {
        challenge == nil ? !email.trimmed.isEmpty && !password.isEmpty : code.count == 6
    }

    var body: some View {
        GeometryReader { frame in
            ScrollView {
                VStack(spacing: 22) {
                    VStack(spacing: 14) {
                        brand
                        Text("Field Cafe Staff").font(.title.bold())
                        Text(challenge == nil ? "スタッフサインイン" : "認証アプリの確認コードを入力してください")
                            .font(.subheadline).foregroundStyle(.secondary)
                    }.padding(.bottom, 6)
                    VStack(spacing: 12) {
                        if challenge != nil {
                            TextField("6 桁の確認コード", text: $code)
                                .textContentType(.oneTimeCode).keyboardType(.staffDigits)
                                .font(.title2.monospacedDigit())
                                .multilineTextAlignment(.center)
                                .onChange(of: code) { input in
                                    let filtered = String(input.filter { $0.isASCII && $0.isNumber }.prefix(6))
                                    if input != filtered { code = filtered }
                                }
                                .loginField()
                        } else {
                            TextField("メールアドレス", text: $email)
                                .textContentType(.username).keyboardType(.emailAddress)
                                .textInputAutocapitalization(.never).disableAutocorrection(true).loginField()
                            SecureField("パスワード", text: $password)
                                .textContentType(.password).loginField()
                        }
                        if let notice = error ?? (attempted ? nil : session.notice) { Notice(notice) }
                        PrimaryButton(challenge == nil ? "サインイン" : "確認する", working: busy) {
                            run {
                                if let challenge {
                                    return .signedIn(try await session.cognito.confirm(challenge, digits: code))
                                }
                                return try await session.cognito.signIn(email: email, password: password)
                            }
                        }
                        .keyboardShortcut(.return, modifiers: .command)
                        .disabled(!ready)
                        if challenge != nil {
                            Button("パスワードの入力に戻る") {
                                challenge = nil
                                code = ""
                                error = nil
                            }.frame(minHeight: 44)
                        }
                    }
                    if challenge == nil {
                        HStack {
                            Rectangle().frame(height: 1)
                            Text("または").font(.footnote).fixedSize().padding(.horizontal, 8)
                            Rectangle().frame(height: 1)
                        }.foregroundStyle(.tertiary)
                        VStack(spacing: 12) {
                            webButton(.google, title: "Google でサインイン", icon: "globe")
                            webButton(.passkey, title: "パスキーでサインイン", icon: "key.fill")
                        }
                        VStack(spacing: 4) {
                            Button("デモで試す") {
                                run { .signedIn(try await session.cognito.demo()) }
                            }.font(.headline).frame(minHeight: 44)
                            Text(Tenant.demoNotice).font(.footnote).foregroundStyle(.secondary)
                                .multilineTextAlignment(.center)
                        }
                    }
                }
                .disabled(busy)
                .frame(maxWidth: 392)
                .padding(.horizontal, 26)
                .padding(.vertical, 32)
                .frame(maxWidth: .infinity, minHeight: frame.size.height)
            }
        }
    }

    private var brand: some View {
        VStack(spacing: 6) {
            HStack(spacing: 6) { square; square.foregroundColor(Color(red: 0.78, green: 0.48, blue: 0.17)) }
            HStack(spacing: 6) { square; square }
        }.accessibilityHidden(true)
    }

    private var square: some View {
        RoundedRectangle(cornerRadius: 5, style: .continuous).frame(width: 22, height: 22)
    }

    private func webButton(_ method: WebLogin.Method, title: String, icon: String) -> some View {
        Button {
            run { .signedIn(try await web.authenticate(method, with: session.cognito)) }
        } label: {
            Label(title, systemImage: icon).font(.body.weight(.medium))
                .frame(maxWidth: .infinity, minHeight: 48)
                .contentShape(Rectangle())
                .overlay(RoundedRectangle(cornerRadius: 12).stroke(Color(uiColor: .separator)))
        }.buttonStyle(.plain)
    }

    private func run(_ operation: @escaping () async throws -> Authentication) {
        guard !busy else { return }
        busy = true
        error = nil
        attempted = true
        Task {
            defer { busy = false; code = "" }
            do {
                switch try await operation() {
                case .signedIn(let tokens):
                    password = ""
                    await session.login(tokens)
                case .needsCode(let next):
                    password = ""
                    challenge = next
                }
            } catch is CancellationError { return }
            catch CafeError.expired {
                challenge = nil
                self.error = "サインインの手続きが切れました。もう一度お試しください。"
            } catch { self.error = message(for: error) }
        }
    }
}

private extension View {
    func loginField() -> some View {
        self.padding(.horizontal, 14).frame(minHeight: 52)
            .background(Color(uiColor: .secondarySystemBackground), in: RoundedRectangle(cornerRadius: 12))
    }
}
