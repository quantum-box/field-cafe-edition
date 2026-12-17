// `field-glass:Glass`・`TabBar`・`MenuList`・`RecordList` の登録。Rust 側の `NativeGlass` と名前・属性をそろえる。

import CoreGraphics
import WhiskerModule

@WhiskerModule
public final class GlassModule: Module {
    public override func definition() -> ModuleDefinition {
        ModuleDefinition {
            Name("Glass")
            View("field-glass:Glass", FieldGlassView.self) {
                Prop("corner-radius") { (view: FieldGlassView, value: WhiskerValue) in
                    // Rust からは文字列で届くことがあるので、数でも文字でも読む。
                    let radius = value.asDouble ?? Double(value.asString ?? "") ?? 0
                    view.setCornerRadius(CGFloat(radius))
                }
            }
            View("field-glass:TabBar", FieldTabBarView.self) {
                Prop("items") { (view: FieldTabBarView, value: WhiskerValue) in
                    view.setItems(value.asString ?? "")
                }
                Prop("icons") { (view: FieldTabBarView, value: WhiskerValue) in
                    view.setIcons(value.asString ?? "")
                }
                Prop("selected") { (view: FieldTabBarView, value: WhiskerValue) in
                    let index = value.asInt.map { Int($0) } ?? Int(value.asString ?? "") ?? 0
                    view.setSelected(index)
                }
                Events("select")
            }
            View("field-glass:MenuList", FieldMenuListView.self) {
                Prop("sections") { (view: FieldMenuListView, value: WhiskerValue) in
                    view.setSections(value.asString ?? "[]")
                }
                Events("select")
            }
            View("field-glass:RecordList", FieldRecordListView.self) {
                Prop("rows") { (view: FieldRecordListView, value: WhiskerValue) in
                    view.setRows(value.asString ?? "[]")
                }
                Prop("header") { (view: FieldRecordListView, value: WhiskerValue) in
                    view.setHeader(value.asString ?? "")
                }
                Prop("message") { (view: FieldRecordListView, value: WhiskerValue) in
                    view.setMessage(value.asString ?? "")
                }
                Prop("placeholder") { (view: FieldRecordListView, value: WhiskerValue) in
                    view.setPlaceholder(value.asString ?? "")
                }
                Prop("refreshing") { (view: FieldRecordListView, value: WhiskerValue) in
                    view.setRefreshing(value.asBool ?? (value.asString == "true"))
                }
                Prop("bottom-inset") { (view: FieldRecordListView, value: WhiskerValue) in
                    let inset = value.asDouble ?? Double(value.asString ?? "") ?? 0
                    view.setBottomInset(CGFloat(inset))
                }
                Events("select", "search", "refresh")
            }
            View("field-glass:Sheet", FieldSheetView.self) {
                Prop("title") { (view: FieldSheetView, value: WhiskerValue) in
                    view.setTitle(value.asString ?? "")
                }
                Prop("sections") { (view: FieldSheetView, value: WhiskerValue) in
                    view.setSections(value.asString ?? "[]")
                }
                Prop("search") { (view: FieldSheetView, value: WhiskerValue) in
                    view.setSearch(value.asString ?? "")
                }
                Prop("action") { (view: FieldSheetView, value: WhiskerValue) in
                    view.setAction(value.asString ?? "")
                }
                Prop("action-enabled") { (view: FieldSheetView, value: WhiskerValue) in
                    view.setActionEnabled(value.asBool ?? (value.asString == "true"))
                }
                Prop("open") { (view: FieldSheetView, value: WhiskerValue) in
                    view.setOpen(value.asBool ?? (value.asString == "true"))
                }
                Events("select", "dismiss")
            }
            View("field-glass:Backdrop", FieldBackdropView.self) {}
            View("field-glass:KeyboardObserver", FieldKeyboardObserverView.self) {
                Events("change")
            }
            View("field-glass:AttachButton", FieldAttachButtonView.self) {
                Events("pick")
            }
            View("field-glass:KeepAwake", FieldKeepAwakeView.self) {}
            View("field-glass:WebSignIn", FieldWebSignInView.self) {
                Prop("request") { (view: FieldWebSignInView, value: WhiskerValue) in
                    view.setRequest(value.asString ?? "")
                }
                Events("finish")
            }
            View("field-glass:Chime", FieldChimeView.self) {
                Prop("count") { (view: FieldChimeView, value: WhiskerValue) in
                    let count = value.asInt.map { Int($0) } ?? Int(value.asString ?? "") ?? 0
                    view.setCount(count)
                }
            }
            View("field-glass:AppearanceObserver", FieldAppearanceObserverView.self) {
                Events("change")
            }
            View("field-glass:NavBar", FieldNavBarView.self) {
                Prop("title") { (view: FieldNavBarView, value: WhiskerValue) in
                    view.setTitle(value.asString ?? "")
                }
                Prop("back") { (view: FieldNavBarView, value: WhiskerValue) in
                    view.setBack(value.asString ?? "")
                }
                Prop("menu") { (view: FieldNavBarView, value: WhiskerValue) in
                    view.setMenu(value.asBool ?? (value.asString == "true"))
                }
                Prop("action") { (view: FieldNavBarView, value: WhiskerValue) in
                    view.setAction(value.asString ?? "")
                }
                Events("press")
            }
        }
    }
}
