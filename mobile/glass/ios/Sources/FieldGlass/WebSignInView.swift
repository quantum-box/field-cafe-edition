// 見えない部品。Google やパスキーでのサインインのために、Cognito のサインイン画面を
// iOS のサインイン用ブラウザ（ASWebAuthenticationSession）で開く。
// 作りは field-exec-ios の WebSignIn（FieldExec/Auth/CognitoClient.swift）と同じ。
//
// Rust から届くもの：
// - "request" … {"id","url","scheme"} の JSON。id が変わるたびに 1 回開く。空なら何もしない。
// Rust へ知らせるもの：
// - "finish" { id, url } … 戻り先の URL に戻ってきた
// - "finish" { id, error } … "cancelled"（取りやめた）/ "failed"（開けなかった・通信できなかった）

#if canImport(UIKit)
import AuthenticationServices
import UIKit
import WhiskerModule

@objc(FieldWebSignInView)
public final class FieldWebSignInView: WhiskerUI<UIView>, ASWebAuthenticationPresentationContextProviding {
    private var lastID = ""
    private var current: ASWebAuthenticationSession?

    @objc public override func createView() -> UIView {
        let view = UIView()
        view.isUserInteractionEnabled = false
        return view
    }

    func setRequest(_ json: String) {
        guard let data = json.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let id = object["id"] as? String, !id.isEmpty, id != lastID
        else { return }
        lastID = id
        guard let text = object["url"] as? String, let url = URL(string: text),
              let scheme = object["scheme"] as? String, !scheme.isEmpty
        else {
            finish(id: id, error: "failed")
            return
        }
        // Rust から届くのは画面の更新の途中なので、開くのは次の巡りにする。
        DispatchQueue.main.async { [weak self] in self?.open(id: id, url: url, scheme: scheme) }
    }

    private func open(id: String, url: URL, scheme: String) {
        current?.cancel()
        let handler: ASWebAuthenticationSession.CompletionHandler = { [weak self] callback, error in
            DispatchQueue.main.async {
                guard let self else { return }
                self.current = nil
                if let callback {
                    WhiskerCustomEvent.dispatch(
                        from: self, name: "finish", params: ["id": id, "url": callback.absoluteString])
                } else if let error = error as? ASWebAuthenticationSessionError,
                          error.code == .canceledLogin {
                    self.finish(id: id, error: "cancelled")
                } else {
                    self.finish(id: id, error: "failed")
                }
            }
        }
        let session: ASWebAuthenticationSession
        if #available(iOS 17.4, *) {
            session = ASWebAuthenticationSession(
                url: url, callback: .customScheme(scheme), completionHandler: handler)
        } else {
            session = ASWebAuthenticationSession(
                url: url, callbackURLScheme: scheme, completionHandler: handler)
        }
        session.presentationContextProvider = self
        current = session
        if !session.start() {
            current = nil
            finish(id: id, error: "failed")
        }
    }

    private func finish(id: String, error: String) {
        WhiskerCustomEvent.dispatch(from: self, name: "finish", params: ["id": id, "error": error])
    }

    public func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        if let window { return window }
        let windows = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .flatMap(\.windows)
        return windows.first(where: \.isKeyWindow) ?? windows.first ?? ASPresentationAnchor()
    }
}
#endif
