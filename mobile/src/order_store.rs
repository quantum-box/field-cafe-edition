//! 1 つの会社の中の、どのお店（Field の店舗 `sto_…`）で働いているか。
//!
//! 注文入力・注文ボード・今日の件数が同じものを見るので、ホームが 1 つ持って配る
//! （desktop の OrderStorePicker と同じ決め方）。
//!
//! - お店が 1 つだけなら、そのお店にする（選ぶ画面は出さない）。
//! - 複数あるときは、この端末で前に選んだお店を使う。まだ選んでいなければ「未選択」で、
//!   注文は店舗未指定で入り、注文ボードは全部のお店の注文を出す。
//! - 選んだお店は会社ごとに端末に覚える。

use serde_json::{Value, json};

use super::*;
use crate::staff::{self, spawn_owned_by};

/// 選んだお店を覚えておく鍵（API のパスではない）。
const CHOSEN_KEY: &str = "#order-store";
/// お店の一覧を覚えておく鍵。
const STORES_PATH: &str = "/v1/order-stores";

#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct PhysicalStore {
    pub id: String,
    pub name: String,
}

/// 使うお店。1 つだけならそれ、複数なら選んだお店（一覧に無いものは無視）。
pub fn effective_store(stores: &[PhysicalStore], chosen: &str) -> Option<PhysicalStore> {
    match stores {
        [only] => Some(only.clone()),
        _ => stores.iter().find(|store| store.id == chosen).cloned(),
    }
}

/// このお店の画面に出す注文か。お店が決まっていなければ全部。お店の入っていない注文
/// （古い注文など）は、見落とさないようにどのお店でも出す。
pub fn shows_order(order: &Value, store: Option<&str>) -> bool {
    match (store, order["storeId"].as_str().filter(|id| !id.is_empty())) {
        (Some(store), Some(id)) => id == store,
        _ => true,
    }
}

#[derive(Clone, Copy)]
pub struct OrderStore {
    token: RwSignal<Option<String>>,
    tenant: RwSignal<Option<Tenant>>,
    stores: RwSignal<Vec<PhysicalStore>>,
    chosen: RwSignal<String>,
    /// お店を選ぶ一覧を開いているか。
    pub picking: RwSignal<bool>,
    owner: Option<whisker::Owner>,
}

impl OrderStore {
    /// ホームの中で 1 回だけ呼ぶ。覚えておいた一覧をすぐ出し、裏で取り直す。
    pub fn new(token: RwSignal<Option<String>>, tenant: RwSignal<Option<Tenant>>) -> Self {
        let store = Self {
            token,
            tenant,
            stores: signal(Vec::new()),
            chosen: signal(String::new()),
            picking: signal(false),
            owner: whisker::Owner::current(),
        };
        store.load();
        store
    }

    fn load(self) {
        let OrderStore {
            token,
            tenant,
            stores,
            chosen,
            owner,
            ..
        } = self;
        let Some(current) = tenant.get_untracked() else {
            return;
        };
        if let Some(id) =
            cache::get(&current, CHOSEN_KEY).and_then(|v| v.as_str().map(str::to_owned))
        {
            chosen.set(id);
        }
        if let Some(list) = cache::get(&current, STORES_PATH)
            .and_then(|v| serde_json::from_value::<Vec<PhysicalStore>>(v).ok())
        {
            stores.set(list);
        }
        // サインインしていなければ（テストなど）取り直さない。
        if token.with_untracked(Option::is_none) {
            return;
        }
        spawn_owned_by(owner, async move {
            let for_cache = current.clone();
            let result = authed(token, move |access| {
                api::fetch_order_stores(access, &current)
            })
            .await;
            // 読めなくても、覚えていた一覧か「店舗未指定」で注文は取れる。
            if let Ok(list) = result {
                if let Ok(value) = serde_json::to_value(&list) {
                    cache::put(&for_cache, STORES_PATH, &value);
                }
                stores.set(list);
            }
        });
    }

    /// 使うお店（読み取りは追跡する）。
    pub fn current(self) -> Option<PhysicalStore> {
        let chosen = self.chosen.get();
        self.stores.with(|stores| effective_store(stores, &chosen))
    }

    pub fn current_untracked(self) -> Option<PhysicalStore> {
        let chosen = self.chosen.get_untracked();
        self.stores
            .with_untracked(|stores| effective_store(stores, &chosen))
    }

    /// 選べるお店が 2 つ以上あるか。1 つなら選ぶ画面は出さない。
    pub fn has_choice(self) -> bool {
        self.stores.with(|stores| stores.len() > 1)
    }

    /// お店が 2 つ以上あるのに、まだ選んでいないか。今日の件数はどのお店の分か決まらないので出さない。
    pub fn undecided_untracked(self) -> bool {
        self.stores.with_untracked(|stores| stores.len() > 1) && self.current_untracked().is_none()
    }

    pub fn choose(self, id: &str) {
        self.chosen.set(id.to_owned());
        self.picking.set(false);
        if let Some(current) = self.tenant.get_untracked() {
            cache::put(&current, CHOSEN_KEY, &json!(id));
        }
    }
}

pub(crate) fn chip_label(store: Option<&PhysicalStore>) -> String {
    match store {
        Some(store) => format!("{} ▾", store.name),
        None => "お店を選ぶ ▾".to_owned(),
    }
}

/// 画面の上に置く、今のお店とその切り替え。お店が 1 つの会社では何も出さない。
#[component]
pub fn store_chip(store: OrderStore) -> Element {
    render! {
        Show(when: move || store.has_choice()) {
            View(
                style: css!(
                    display: Display::Flex,
                    flex_direction: FlexDirection::Row,
                    flex_shrink: 0.0,
                    padding: (px(4), px(16)),
                ),
            ) {
                View(
                    style: computed(move || staff::chip_style(store.current().is_none())),
                    on_tap: move |_| store.picking.set(true),
                ) {
                    Text(
                        value: computed(move || chip_label(store.current().as_ref())),
                        style: computed(move || staff::chip_text_style(store.current().is_none())),
                    )
                }
            }
        }
    }
}

/// お店を選ぶ一覧。ホームに 1 つだけ置く。
#[component]
pub fn store_picker(store: OrderStore) -> Element {
    let OrderStore {
        stores,
        chosen,
        picking,
        ..
    } = store;

    #[cfg(target_os = "ios")]
    {
        let sections = computed(move || {
            let chosen = chosen.get();
            let rows: Vec<Value> = stores.with(|stores| {
                stores
                    .iter()
                    .map(|s| {
                        json!({
                            "key": format!("store:{}", s.id),
                            "title": s.name,
                            "subtitle": "",
                            "accessory": if s.id == chosen { "check" } else { "none" },
                        })
                    })
                    .collect()
            });
            json!([{ "title": "注文を受けるお店", "rows": rows }]).to_string()
        });
        render! {
            SystemSheet(
                open: picking,
                title: computed(|| "お店を選ぶ".to_owned()),
                sections: sections,
                search: computed(|| "お店を検索".to_owned()),
                on_select: move |key: String| {
                    if let Some(id) = key.strip_prefix("store:") {
                        store.choose(id);
                    }
                },
                on_dismiss: move |_| picking.set(false),
            )
        }
    }

    #[cfg(not(target_os = "ios"))]
    render! {
        Show(when: move || picking.get()) {
            View(
                style: css!(
                    position: PositionKind::Absolute,
                    top: px(0), bottom: px(0), left: px(0), right: px(0),
                    background_color: Color::rgba(0, 0, 0, 0.4),
                    padding: (px(72), px(24)),
                    display: Display::Flex,
                    flex_direction: FlexDirection::Column,
                ).z_index(30),
                on_tap_catch: |_| {},
            ) {
                View(style: css!(
                    background_color: hex(FILL),
                    border_radius: px(24),
                    padding: px(16),
                    gap: px(12),
                    display: Display::Flex,
                    flex_direction: FlexDirection::Column,
                )) {
                    Text(value: "お店を選ぶ", style: css!(color: hex(LABEL), font_size: px(20)))
                    ForEach(
                        each: move || stores.get(),
                        key: |s: &PhysicalStore| s.id.clone(),
                        children: move |s: ReadSignal<PhysicalStore>| {
                            let s = s.get_untracked();
                            let id = s.id.clone();
                            let for_style = s.id.clone();
                            let active = computed(move || chosen.get() == for_style);
                            render! {
                                View(
                                    style: computed(move || staff::chip_style(active.get())),
                                    on_tap: move |_| store.choose(&id),
                                ) {
                                    Text(value: s.name, style: computed(move || staff::chip_text_style(active.get())))
                                }
                            }
                        },
                    )
                    View(
                        style: staff::chip_style(false),
                        on_tap: move |_| picking.set(false),
                    ) {
                        Text(value: "キャンセル", style: staff::chip_text_style(false))
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store(id: &str) -> PhysicalStore {
        PhysicalStore {
            id: id.into(),
            name: format!("{id} 店"),
        }
    }

    #[test]
    fn a_single_store_is_used_without_choosing() {
        assert_eq!(effective_store(&[store("a")], ""), Some(store("a")));
        assert_eq!(effective_store(&[store("a")], "gone"), Some(store("a")));
    }

    #[test]
    fn with_several_stores_only_a_listed_choice_counts() {
        let stores = [store("a"), store("b")];
        assert_eq!(effective_store(&stores, ""), None);
        assert_eq!(effective_store(&stores, "b"), Some(store("b")));
        assert_eq!(effective_store(&stores, "closed"), None);
        assert_eq!(effective_store(&[], "a"), None);
    }

    #[test]
    fn the_board_shows_this_store_and_orders_without_a_store() {
        let order = |id: Option<&str>| json!({ "storeId": id });
        assert!(shows_order(&order(Some("a")), Some("a")));
        assert!(!shows_order(&order(Some("b")), Some("a")));
        assert!(shows_order(&order(None), Some("a")));
        assert!(shows_order(&order(Some("")), Some("a")));
        assert!(shows_order(&order(Some("b")), None));
    }
}
