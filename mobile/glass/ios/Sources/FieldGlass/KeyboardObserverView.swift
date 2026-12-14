// 見えない部品。キーボードが出る・引っ込むたびに、画面の下端から測った高さを
// "change" { height } で Rust に知らせる。
//
// キーボードが出ている間は、画面を下へなでるとキーボードを閉じる。入力のある画面には
// どこにもこの部品があるので、ここで見張る。

#if canImport(UIKit)
import UIKit
import WhiskerModule

@objc(FieldKeyboardObserverView)
public final class FieldKeyboardObserverView: WhiskerUI<UIView> {
    private var observer: NSObjectProtocol?
    // 見張りは窓に 1 つだけ。部品がいくつあっても、キーボードの状態を同じものに知らせる。
    private let dismiss = KeyboardSwipeDown.shared

    @objc public override func createView() -> UIView {
        let view = HostView()
        view.isUserInteractionEnabled = false
        view.onWindow = { [weak self] window in self?.dismiss.attach(to: window) }
        observer = NotificationCenter.default.addObserver(
            forName: UIResponder.keyboardWillChangeFrameNotification, object: nil, queue: .main
        ) { [weak self] note in
            self?.keyboardWillChange(note)
        }
        return view
    }

    deinit {
        if let observer { NotificationCenter.default.removeObserver(observer) }
    }

    private func keyboardWillChange(_ note: Notification) {
        guard let frame = note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect else { return }
        let screen = window?.windowScene?.screen.bounds ?? UIScreen.main.bounds
        // 画面の下にくっついたキーボードだけを数える。iPad の浮いたキーボード・分割キーボード
        // は画面の途中にあり、下端から測ると画面の大半を隠したことになって、ダイアログが
        // 潰れて入力欄が消えた（2026-12-14）。くっついていても隠すのは重なった分だけ。
        let docked = frame.maxY >= screen.maxY - 1
        let height = docked ? max(0, screen.intersection(frame).height) : 0
        dismiss.keyboardShown = height > 0
        // 一覧やダイアログのスクロールでも閉じる（iOS のメモやメッセージと同じ）。
        if height > 0, let window { KeyboardSwipeDown.dismissOnDrag(in: window) }
        WhiskerCustomEvent.dispatch(from: self, name: "change", params: ["height": Double(height)])
    }
}

/// 窓に付いた・外れたを知らせる入れ物。
private final class HostView: UIView {
    var onWindow: ((UIWindow?) -> Void)?

    override func didMoveToWindow() {
        super.didMoveToWindow()
        onWindow?(window)
    }
}

/// 窓全体で下向きのなでる動きを見張り、キーボードを閉じる。触れたものはそのまま届ける。
final class KeyboardSwipeDown: NSObject, UIGestureRecognizerDelegate {
    static let shared = KeyboardSwipeDown()
    private let pan = UIPanGestureRecognizer()
    var keyboardShown = false

    override init() {
        super.init()
        pan.addTarget(self, action: #selector(didPan))
        pan.delegate = self
        pan.cancelsTouchesInView = false
        pan.delaysTouchesBegan = false
        pan.delaysTouchesEnded = false
    }

    func attach(to window: UIWindow?) {
        guard let window, pan.view !== window else { return }
        detach()
        window.addGestureRecognizer(pan)
    }

    /// 窓の中のスクロールを、なでたらキーボードを閉じるようにする。
    static func dismissOnDrag(in view: UIView) {
        if let scroll = view as? UIScrollView, !(view is UITextView) {
            scroll.keyboardDismissMode = .onDrag
        }
        view.subviews.forEach { dismissOnDrag(in: $0) }
    }

    private func detach() {
        pan.view?.removeGestureRecognizer(pan)
    }

    @objc private func didPan() {
        guard keyboardShown, pan.state == .changed || pan.state == .ended else { return }
        let move = pan.translation(in: pan.view)
        if move.y > 24 && move.y > abs(move.x) {
            pan.view?.endEditing(true)
        }
    }

    func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
        guard keyboardShown else { return false }
        let v = pan.velocity(in: pan.view)
        return v.y > 0 && v.y > abs(v.x)
    }

    func gestureRecognizer(
        _ recognizer: UIGestureRecognizer,
        shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer
    ) -> Bool {
        true
    }
}
#endif
