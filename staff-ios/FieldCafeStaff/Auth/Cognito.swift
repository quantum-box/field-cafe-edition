import AuthenticationServices
import CryptoKit
import Foundation

struct Tokens: Sendable {
    let access: String
    let refresh: String?
}

struct CodeChallenge {
    let session: String
    let username: String
}

enum Authentication {
    case signedIn(Tokens)
    case needsCode(CodeChallenge)
}

struct Cognito: Sendable {
    static let client = "5n3h0du82ll3t02m99gnr8qj27"
    static let hosted = URL(string: "https://auth-pool.n1.tachy.one")!
    private static let endpoint = URL(string: "https://cognito-idp.ap-northeast-1.amazonaws.com")!
    let http: HTTP

    private struct Response: Decodable {
        struct Result: Decodable { let AccessToken: String; let RefreshToken: String? }
        let AuthenticationResult: Result?
        let ChallengeName: String?
        let ChallengeParameters: [String: String]?
        let Session: String?
        let __type: String?

        func tokens() throws -> Tokens {
            guard let result = AuthenticationResult, !result.AccessToken.isEmpty else {
                throw CafeError.input("このアカウントでは追加の確認が必要です。ブラウザからサインインしてください。")
            }
            return Tokens(access: result.AccessToken, refresh: result.RefreshToken)
        }
    }

    private func call(_ action: String, _ fields: [String: Any]) async throws -> Response {
        var request = try URLRequest(Self.endpoint, "/", method: "POST")
        request.setValue("application/x-amz-json-1.1", forHTTPHeaderField: "Content-Type")
        request.setValue("AWSCognitoIdentityProviderService.\(action)", forHTTPHeaderField: "X-Amz-Target")
        var body = fields
        body["ClientId"] = Self.client
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, status) = try await http.response(request)
        let result: Response = try decode(data)
        guard (200..<300).contains(status) else {
            let kind = result.__type?.components(separatedBy: "#").last
            switch kind {
            case "NotAuthorizedException" where fields["AuthFlow"] as? String == "USER_PASSWORD_AUTH":
                throw CafeError.input("メールアドレスかパスワードが違います。")
            case "NotAuthorizedException", "ExpiredCodeException": throw CafeError.expired
            case "CodeMismatchException": throw CafeError.input("認証アプリの最新の 6 桁を入力してください。")
            case "UserNotFoundException": throw CafeError.input("このアカウントが見つかりません。")
            case "UserNotConfirmedException": throw CafeError.input("アカウントの確認が終わっていません。")
            default: throw CafeError.input("サインインできませんでした。少し待ってからもう一度お試しください。")
            }
        }
        return result
    }

    func signIn(email: String, password: String) async throws -> Authentication {
        let result = try await call("InitiateAuth", [
            "AuthFlow": "USER_PASSWORD_AUTH",
            "AuthParameters": ["USERNAME": email.trimmed, "PASSWORD": password]
        ])
        if result.ChallengeName == "SOFTWARE_TOKEN_MFA" {
            guard let session = result.Session?.nonBlank else { throw CafeError.invalidResponse }
            let user = result.ChallengeParameters?["USER_ID_FOR_SRP"]?.nonBlank ?? email.trimmed
            return .needsCode(CodeChallenge(session: session, username: user))
        }
        return .signedIn(try result.tokens())
    }

    func confirm(_ challenge: CodeChallenge, digits: String) async throws -> Tokens {
        try await call("RespondToAuthChallenge", [
            "ChallengeName": "SOFTWARE_TOKEN_MFA", "Session": challenge.session,
            "ChallengeResponses": ["USERNAME": challenge.username, "SOFTWARE_TOKEN_MFA_CODE": digits]
        ]).tokens()
    }

    func renew(_ refresh: String) async throws -> Tokens {
        try await call("InitiateAuth", [
            "AuthFlow": "REFRESH_TOKEN_AUTH", "AuthParameters": ["REFRESH_TOKEN": refresh]
        ]).tokens()
    }

    func revoke(_ refresh: String) async {
        _ = try? await call("RevokeToken", ["Token": refresh])
    }

    func demo() async throws -> Tokens {
        let (data, status) = try await http.response(URLRequest(Service.field, "/v1/public/demo/login", method: "POST"))
        if status == 429 { throw CafeError.rejected(status, "") }
        guard (200..<300).contains(status),
              let tokens = try? JSONDecoder().decode(Response.self, from: data).tokens()
        else { throw CafeError.input("デモを今は使えません。") }
        return tokens
    }

    func exchange(_ request: WebLogin, callback: URL) async throws -> Tokens {
        struct Grant: Decodable { let access_token: String; let refresh_token: String? }
        var post = try URLRequest(Self.hosted, "/oauth2/token", method: "POST")
        post.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        let fields = ["grant_type": "authorization_code", "client_id": Self.client,
                      "redirect_uri": WebLogin.redirect, "code_verifier": request.verifier,
                      "code": try request.code(from: callback)]
        post.httpBody = Data(fields.map { key, value in
            "\(key)=\(value.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? "")"
        }.joined(separator: "&").utf8)
        let grant: Grant = try await decode(http.data(post))
        guard !grant.access_token.isEmpty else { throw CafeError.invalidResponse }
        return Tokens(access: grant.access_token, refresh: grant.refresh_token)
    }
}

struct WebLogin {
    enum Method { case google, passkey }
    static let redirect = "fieldcafe-staff://auth/callback"
    let url: URL
    let state: String
    let verifier: String

    init(method: Method) throws {
        func base64URL(_ data: Data) -> String {
            data.base64EncodedString().replacingOccurrences(of: "/", with: "_")
                .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "=", with: "")
        }
        func random(_ count: Int) throws -> String {
            var bytes = [UInt8](repeating: 0, count: count)
            guard SecRandomCopyBytes(kSecRandomDefault, count, &bytes) == errSecSuccess
            else { throw CafeError.input("サインインを開始できませんでした。") }
            return base64URL(Data(bytes))
        }
        state = try random(32)
        verifier = try random(64)
        var parts = URLComponents(url: Cognito.hosted, resolvingAgainstBaseURL: false)!
        parts.path = "/oauth2/authorize"
        var parameters = [
            "response_type": "code", "client_id": Cognito.client, "state": state, "lang": "ja",
            "redirect_uri": Self.redirect, "scope": "openid email profile aws.cognito.signin.user.admin",
            "code_challenge_method": "S256", "code_challenge": base64URL(Data(SHA256.hash(data: Data(verifier.utf8)))),
            "prompt": method == .google ? "select_account" : "login"
        ]
        if method == .google { parameters["identity_provider"] = "Google" }
        parts.queryItems = parameters.map { URLQueryItem(name: $0.key, value: $0.value) }
        guard let url = parts.url else { throw CafeError.invalidResponse }
        self.url = url
    }

    func code(from url: URL) throws -> String {
        guard var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { throw CafeError.invalidResponse }
        let items = parts.queryItems ?? []
        parts.query = nil
        func values(_ name: String) -> [String] { items.filter { $0.name == name }.map { $0.value ?? "" } }
        guard parts.string == Self.redirect, values("state") == [state], values("error").isEmpty,
              values("code").count == 1, let code = values("code").first?.nonBlank
        else { throw CafeError.input("サインインを確認できませんでした。もう一度お試しください。") }
        return code
    }
}

@MainActor
final class WebAuthenticator: NSObject, ASWebAuthenticationPresentationContextProviding {
    private var active: ASWebAuthenticationSession?

    func authenticate(_ method: WebLogin.Method, with cognito: Cognito) async throws -> Tokens {
        let login = try WebLogin(method: method)
        defer { active = nil }
        let callback: URL = try await withCheckedThrowingContinuation { continuation in
            let handler: ASWebAuthenticationSession.CompletionHandler = { url, error in
                if let url { continuation.resume(returning: url) }
                else if (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin {
                    continuation.resume(throwing: CancellationError())
                } else { continuation.resume(throwing: CafeError.input("サインインを完了できませんでした。")) }
            }
            let session: ASWebAuthenticationSession
            if #available(iOS 17.4, *) {
                session = ASWebAuthenticationSession(url: login.url, callback: .customScheme("fieldcafe-staff"), completionHandler: handler)
            } else {
                session = ASWebAuthenticationSession(url: login.url, callbackURLScheme: "fieldcafe-staff", completionHandler: handler)
            }
            session.presentationContextProvider = self
            active = session
            if !session.start() {
                continuation.resume(throwing: CafeError.input("サインイン画面を開けませんでした。"))
            }
        }
        return try await cognito.exchange(login, callback: callback)
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        return scenes.flatMap(\.windows).first(where: \.isKeyWindow) ?? ASPresentationAnchor()
    }
}
