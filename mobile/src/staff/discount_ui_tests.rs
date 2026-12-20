// Exercise the actual Whisker components and tap handlers without a native host.
use super::*;
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    rc::Rc,
};
use whisker::WhiskerValue;
use whisker::runtime::view::{BindType, DynRenderer, install_renderer, uninstall_renderer};

type Listener = Rc<dyn Fn(WhiskerValue)>;
#[derive(Default, Clone)]
struct Screen {
    next: Rc<Cell<u32>>,
    labels: Rc<RefCell<HashMap<u32, String>>>,
    parents: Rc<RefCell<HashMap<u32, u32>>>,
    taps: Rc<RefCell<HashMap<u32, Listener>>>,
}

impl DynRenderer for Screen {
    fn create_element(&self, _: ElementTag) -> Element {
        let id = self.next.get() + 1;
        self.next.set(id);
        Element::from_raw(id)
    }
    fn create_element_by_name(&self, _: &str) -> Element {
        self.create_element(ElementTag::View)
    }
    fn release_element(&self, h: Element) {
        self.labels.borrow_mut().remove(&h.id());
        self.taps.borrow_mut().remove(&h.id());
    }
    fn set_attribute(&self, h: Element, key: &str, value: &str) {
        if matches!(key, "value" | "text") {
            self.labels.borrow_mut().insert(h.id(), value.into());
        }
    }
    fn append_child(&self, parent: Element, child: Element) {
        self.parents.borrow_mut().insert(child.id(), parent.id());
    }
    fn remove_child(&self, _: Element, child: Element) {
        self.parents.borrow_mut().remove(&child.id());
    }
    fn set_event_listener(
        &self,
        h: Element,
        name: &str,
        _: BindType,
        callback: Box<dyn Fn(WhiskerValue)>,
    ) {
        if name == "tap" {
            self.taps.borrow_mut().insert(h.id(), callback.into());
        }
    }
    fn set_root(&self, _: Element) {}
    fn flush(&self) {}
}
impl Screen {
    fn find(&self, label: &str) -> u32 {
        let labels = self.labels.borrow();
        *labels
            .iter()
            .find(|(_, s)| s.contains(label))
            .unwrap_or_else(|| panic!("{label} missing from {labels:?}"))
            .0
    }
    fn tap(&self, label: &str) {
        let mut id = self.find(label);
        let listener = loop {
            if let Some(f) = self.taps.borrow().get(&id).cloned() {
                break f;
            }
            id = *self.parents.borrow().get(&id).expect("tappable ancestor");
        };
        listener(WhiskerValue::Null);
        whisker::flush();
    }
}
#[test]
fn order_and_manager_render_selection_replacement_and_editors() {
    let runtime =
        whisker::runtime::RuntimeContext::new(whisker::runtime::RuntimeWakeHandle::new(|| {}));
    runtime.enter(|| {
        let screen = Screen::default();
        let previous = install_renderer(Box::new(screen.clone()));
        let home = whisker::Owner::new(None);
        home.with(|| {
            let (token, tenant) = (signal(None), signal(None));
            let pad = Pad::new(token, tenant, OrderStore::new(token, tenant));
            tenant.set(Some(Tenant {
                id: "tn_test".into(),
                name: "カフェ".into(),
                environment: "sandbox".into(),
                platform_id: "tn_test".into(),
            }));
            let (catalog, lines) = tests::fixture();
            pad.catalog.set(Some(catalog));
            pad.cart.set(lines);
            let open = pad.manage_discounts;
            let _tree = render! {
                View(){
                    Show(when:move||!open.get()){
                        DiscountRows(pad:pad)
                        AppliedRow(pad:pad)
                    }
                    Show(when:move||open.get()){
                        Manager(pad:pad,open:open,back_label:"注文入力")
                    }
                }
            };
            whisker::flush();
            screen.tap("ドリンク　−");
            assert_eq!(pad.discount_amount(), 150);
            screen.tap("全品　−");
            screen.tap("割引を入れ替える");
            assert_eq!(pad.discount_amount(), 200);
            screen.tap("外す");
            assert_eq!(pad.discount_amount(), 0);
            open.set(true);
            whisker::flush();
            screen.tap("ドリンク　有効");
            screen.find("割引の編集");
            screen.find("対象1件　ラテ");
            screen.tap("戻る");
            screen.tap("割引を登録");
            screen.find("割引の登録");
            screen.tap("保存");
            screen.find("割引名を60文字以内");
        });
        home.dispose();
        uninstall_renderer(previous);
    });
}
