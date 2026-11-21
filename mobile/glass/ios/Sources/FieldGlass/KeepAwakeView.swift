// 見えない部品。置かれている間は画面を暗くしない（自動ロックしない）。
// 注文ボードのように、開きっぱなしで見る画面に置く。外れたら元に戻す。

#if canImport(UIKit)
import UIKit
import WhiskerModule

@objc(FieldKeepAwakeView)
public final class FieldKeepAwakeView: WhiskerUI<UIView> {
    @objc public override func createView() -> UIView {
        let view = AwakeHolder()
        view.isUserInteractionEnabled = false
        return view
    }
}

private final class AwakeHolder: UIView {
    override func didMoveToWindow() {
        super.didMoveToWindow()
        UIApplication.shared.isIdleTimerDisabled = window != nil
    }
}
#endif
