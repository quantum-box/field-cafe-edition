//! Registered discounts are never cart lines. Local prices are for preview only.
use super::*;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Selection {
    store: String,
    id: String,
    revision: u64,
    request_key: String,
}
#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Choice {
    id: String,
    name: String,
    storefront_id: Option<String>,
    category_id: Option<String>,
}
#[derive(Clone, Debug, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Rule {
    id: String,
    revision: u64,
    name: String,
    active: bool,
    scope: String,
    targets: Vec<String>,
    excluded_products: Vec<String>,
    minimum_yen: i64,
    kind: String,
    value: i64,
}
#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Catalog {
    store_id: String,
    rules: Vec<Rule>,
    products: Vec<Choice>,
    categories: Vec<Choice>,
    variants: Vec<Choice>,
}
const SCOPES: [&str; 4] = ["all", "product", "category", "variant"];
const LABELS: [&str; 4] = ["全品", "商品", "カテゴリ", "種類"];
pub(super) const FILTER: &str = "\0discount";
impl Catalog {
    fn choices(&self, scope: &str) -> &[Choice] {
        match scope {
            "product" => &self.products,
            "category" => &self.categories,
            "variant" => &self.variants,
            _ => &[],
        }
    }
    fn rule(&self, selection: &Selection) -> Option<&Rule> {
        self.rules.iter().find(|r| {
            self.store_id == selection.store
                && r.active
                && r.id == selection.id
                && r.revision == selection.revision
        })
    }
    fn product(&self, line: &CartLine) -> Option<&Choice> {
        self.products.iter().find(|p| {
            p.id == line.product_id || p.storefront_id.as_deref() == Some(line.product_id.as_str())
        })
    }
    fn matches(&self, r: &Rule, line: &CartLine) -> bool {
        let Some(p) = self.product(line) else {
            return r.scope == "all" && r.excluded_products.is_empty();
        };
        !r.excluded_products.contains(&p.id)
            && match r.scope.as_str() {
                "all" => true,
                "product" => r.targets.contains(&p.id),
                "category" => p
                    .category_id
                    .as_ref()
                    .is_some_and(|id| r.targets.contains(id)),
                "variant" => line
                    .variant_id
                    .as_ref()
                    .is_some_and(|id| r.targets.contains(id)),
                _ => false,
            }
    }
    fn quote(&self, r: &Rule, lines: &[CartLine]) -> Result<(i64, i64), String> {
        let base = lines
            .iter()
            .filter(|line| self.matches(r, line))
            .map(|line| line.unit_price * i64::from(line.quantity))
            .sum::<i64>();
        if base <= 0 {
            return Err("対象商品がありません".into());
        }
        if base < r.minimum_yen {
            return Err(format!("あと{}で利用可", yen(r.minimum_yen - base)));
        }
        let amount = match r.kind.as_str() {
            "fixed" => base.min(r.value),
            "percent" if (1..=100).contains(&r.value) => {
                (i128::from(base) * i128::from(r.value) / 100) as i64
            }
            _ => 0,
        };
        if amount <= 0 {
            return Err("値引き額が0円です".into());
        }
        Ok((base, amount))
    }
    fn preview(&self, rule: &Rule) -> String {
        let eligible = self
            .products
            .iter()
            .filter(|p| {
                !rule.excluded_products.contains(&p.id)
                    && match rule.scope.as_str() {
                        "all" => true,
                        "product" => rule.targets.contains(&p.id),
                        "category" => p
                            .category_id
                            .as_ref()
                            .is_some_and(|id| rule.targets.contains(id)),
                        _ => false,
                    }
            })
            .map(|p| p.name.as_str())
            .collect::<Vec<_>>();
        match eligible.len() {
            0 => "現在、対象の商品はありません".to_owned(),
            count if count > 5 => format!("対象{count}件　{} ほか", eligible[..5].join("、")),
            count => format!("対象{count}件　{}", eligible.join("、")),
        }
    }
    fn summary(&self, r: &Rule) -> String {
        let amount = if r.kind == "fixed" {
            yen(r.value)
        } else {
            format!("{}%", r.value)
        };
        let mut parts = vec![format!("{amount}引き")];
        if r.scope == "all" {
            parts.push("全品".into())
        } else {
            parts.push(names(self.choices(&r.scope), &r.targets))
        }
        if !r.excluded_products.is_empty() {
            parts.push(format!(
                "{}を除く",
                names(&self.products, &r.excluded_products)
            ))
        }
        if r.minimum_yen > 0 {
            parts.push(format!("対象{}以上", yen(r.minimum_yen)))
        }
        parts.join(" ・ ")
    }
}
fn names(choices: &[Choice], ids: &[String]) -> String {
    ids.iter()
        .map(|id| {
            choices
                .iter()
                .find(|c| &c.id == id)
                .map_or("登録解除済み", |c| c.name.as_str())
        })
        .collect::<Vec<_>>()
        .join("、")
}
fn decode(value: Value, store: &str) -> Result<Catalog, String> {
    serde_json::from_value::<Catalog>(value)
        .ok()
        .filter(|c| c.store_id == store)
        .ok_or_else(|| "店舗の割引を読み直してください".to_owned())
}
impl Pad {
    fn shop(self) -> String {
        self.store.current().map(|s| s.id).unwrap_or_default()
    }
    pub(super) fn load_discounts(self) {
        let Some(current) = self.tenant.get() else {
            return;
        };
        let shop = self.shop();
        self.catalog.set(None);
        self.discount_error.set(String::new());
        self.switch_rule.set(None);
        let tenant_id = current.id.clone();
        let store = shop.clone();
        let generation = self.catalog_generation.get_untracked().wrapping_add(1);
        self.catalog_generation.set(generation);
        spawn_owned_by(self.owner, async move {
            let result = authed(self.token, move |token| {
                api::counter_discounts(token, &current, &store, None)
            })
            .await;
            if self.catalog_generation.get_untracked() != generation
                || self.tenant.get_untracked().map(|t| t.id) != Some(tenant_id)
            {
                return;
            }
            match result.and_then(|v| decode(v, &shop)) {
                Ok(c) => self.catalog.set(Some(c)),
                Err(_) => self
                    .discount_error
                    .set("割引を取得できません。タップして再読み込み".into()),
            }
        })
    }
    pub(super) fn sync_selection(self) {
        if self.busy.get() {
            return;
        }
        if let Some(id) = self.switch_rule.get() {
            let available = self.catalog.with(|catalog| {
                catalog.as_ref().is_some_and(|c| {
                    c.rules.iter().any(|r| {
                        r.id == id && r.active && self.cart.with(|lines| c.quote(r, lines).is_ok())
                    })
                })
            });
            if !available {
                self.switch_rule.set(None);
            }
        }
        let Some(selection) = self.discount.get() else {
            return;
        };
        let error = if self.shop() != selection.store {
            Some("店舗が変わったため割引を外しました".to_owned())
        } else {
            self.catalog.with(|c| {
                c.as_ref().and_then(|c| {
                    let Some(rule) = c.rule(&selection) else {
                        return Some("割引が変更されたため、選び直してください".to_owned());
                    };
                    self.cart.with(|lines| {
                        c.quote(rule, lines)
                            .err()
                            .map(|reason| format!("{}を外しました。{reason}", rule.name))
                    })
                })
            })
        };
        if let Some(message) = error {
            self.discount.set(None);
            self.discount_notice.set(message);
            self.switch_rule.set(None);
        }
    }
    fn select(self, id: &str, confirm: bool) {
        if self.busy.get_untracked()
            || (confirm && self.switch_rule.get_untracked().as_deref() != Some(id))
        {
            return;
        }
        let Some(catalog) = self.catalog.get_untracked() else {
            return;
        };
        let Some(rule) = catalog.rules.iter().find(|r| r.id == id && r.active) else {
            return;
        };
        if self
            .cart
            .with_untracked(|lines| catalog.quote(rule, lines))
            .is_err()
        {
            return;
        }
        if let Some(old) = self.discount.get_untracked() {
            if old.id == id {
                return;
            }
            if !confirm {
                self.switch_rule.set(Some(id.to_owned()));
                return;
            }
        }
        self.switch_rule.set(None);
        self.discount_notice.set(String::new());
        self.discount.set(Some(Selection {
            store: catalog.store_id,
            id: rule.id.clone(),
            revision: rule.revision,
            request_key: session_id(),
        }));
    }
    pub(super) fn discount_amount(self) -> i64 {
        self.discount.with(|d| {
            self.catalog.with(|c| {
                let (Some(c), Some(d)) = (c, d) else { return 0 };
                c.rule(d)
                    .and_then(|r| self.cart.with(|lines| c.quote(r, lines).ok()))
                    .map_or(0, |v| v.1)
            })
        })
    }
    pub(super) fn discount_body(self) -> Result<Option<Value>, String> {
        let Some(d) = self.discount.get_untracked() else {
            return Ok(None);
        };
        let amount = self.discount_amount();
        if amount <= 0 || d.store != self.shop() {
            return Err("割引を再読み込みするか、外してください".into());
        }
        let subtotal = self.cart.with_untracked(|lines| {
            lines
                .iter()
                .map(|l| l.unit_price * i64::from(l.quantity))
                .sum::<i64>()
        });
        Ok(Some(
            json!({"id":d.id,"revision":d.revision,"requestKey":d.request_key,"discountYen":amount,"subtotalYen":subtotal}),
        ))
    }
    pub(super) fn line_label(self, line: &CartLine) -> String {
        let eligible = self.catalog.with(|c| {
            self.discount.with(|d| match (c, d) {
                (Some(c), Some(d)) => c.rule(d).is_some_and(|r| c.matches(r, line)),
                _ => false,
            })
        });
        if eligible {
            format!("割引対象　{}", cart_line_label(line))
        } else {
            cart_line_label(line)
        }
    }
    pub(super) fn visible_rules(self) -> Vec<String> {
        if self
            .category
            .with(|g| g.as_deref().is_some_and(|s| s != FILTER))
        {
            return vec![];
        }
        let query = self.query.get();
        self.catalog.with(|c| {
            c.as_ref()
                .map(|c| {
                    c.rules
                        .iter()
                        .filter(|r| {
                            r.active
                                && search::matches(
                                    &query,
                                    &format!("割引 {} {}", r.name, c.summary(r)),
                                )
                        })
                        .map(|r| r.id.clone())
                        .collect()
                })
                .unwrap_or_default()
        })
    }
}

#[component]
pub(super) fn discount_rows(pad: Pad) -> Element {
    render! {
        View(style:css!(display:Display::Flex,flex_direction:FlexDirection::Column,flex_shrink:0.0)){

            Show(when:move || !pad.visible_rules().is_empty()) {
                SectionHeader(title:"割引 ・ 1注文に1件")
                ForEach(
                    each:move||pad.visible_rules(),
                    key:|id:&String|id.clone(),
                    children:move|id:ReadSignal<String>|{
                        let row=computed(move||{
                            let id=id.get();
                            pad.catalog.with(|catalog|{
                                let Some(c)=catalog else{return String::new()};
                                let Some(rule)=c.rules.iter().find(|r|r.id==id) else{return String::new()};
                                let status=match pad.cart.with(|lines|c.quote(rule,lines)){
                                    Err(reason)=>reason,
                                    Ok((_,amount)) if pad.discount.with(|d|d.as_ref().is_some_and(|d|d.id==id))=>format!("✓ 適用中　−{}",yen(amount)),
                                    Ok((_,amount))=>format!("−{}",yen(amount)),
                                };
                                format!("{}　{status}\n{}",rule.name,c.summary(rule))
                            })
                        });
                        render!{
                            View(style:css!(display:Display::Flex,flex_direction:FlexDirection::Column,flex_shrink:0.0)){
                            View(style:row_style(),on_tap:move |_|pad.select(&id.get_untracked(), false)){
                                Text(value:row,style:css!(font_size:px(16),color:hex(LABEL)))
                            }
                            Show(when:move||pad.switch_rule.get().as_ref()==Some(&id.get())){
                                View(style:row_style()){
                                    Text(value:computed(move||{
                                        let lines=pad.cart.get();
                                        let subtotal=lines.iter().map(|l|l.unit_price*i64::from(l.quantity)).sum::<i64>();
                                        let amount=pad.catalog.with(|c|c.as_ref().and_then(|c|c.rules.iter().find(|r|r.id==id.get()).and_then(|r|c.quote(r,&lines).ok())).map_or(0,|v|v.1));
                                        format!("合計 {} → {}",yen(subtotal-pad.discount_amount()),yen(subtotal-amount))
                                    }),style:css!(font_size:px(16),color:hex(LABEL)))
                                    View(style:button_style(TINT,true),on_tap:move |_|pad.select(&id.get_untracked(), true)){
                                        Text(value:"割引を入れ替える",style:button_text_style())
                                    }
                                    View(style:row_style(),on_tap:move |_|pad.switch_rule.set(None)){
                                        Text(value:"戻る",style:css!(font_size:px(16),color:hex(TINT)))
                                    }
                                }
                            }
                            }
                        }
                    },
                )
            }
            Show(when:move||!pad.discount_error.get().is_empty() && pad.category.get().as_deref()==Some(FILTER)){
                View(style:row_style(),on_tap:move |_|pad.load_discounts()){
                    ErrorNotice(message:computed(move||pad.discount_error.get()))
                }
            }
        }
    }
}
fn row_style() -> Css {
    css!(display:Display::Flex,flex_direction:FlexDirection::Column,gap:px(6),padding:(px(12),px(16)),flex_shrink:0.0).min_height(px(48)).border_bottom(hairline())
}
#[component]
pub(super) fn applied_row(pad: Pad) -> Element {
    render! {
        View(style:css!(display:Display::Flex,flex_direction:FlexDirection::Column,flex_shrink:0.0)){

            Show(when:move || pad.discount.with(Option::is_some)){
                View(style:row_style(),on_tap_catch:move |_|{
                    if !pad.busy.get_untracked(){pad.discount.set(None);pad.switch_rule.set(None);}
                }){
                    Text(value:computed(move||{
                        let Some(c)=pad.catalog.get() else{return "割引を確認中 ・ 外す".to_owned()};
                        let Some(d)=pad.discount.get() else{return String::new()};
                        let Some(rule)=c.rule(&d) else{return String::new()};
                        let Ok((base,amount))=pad.cart.with(|lines|c.quote(rule,lines)) else{return String::new()};
                        format!("{}　−{}　外す\n対象小計 {}",rule.name,yen(amount),yen(base))
                    }),style:css!(color:hex(TINT),font_size:px(16)))
                }
            }
            Show(when:move||!pad.discount_notice.get().is_empty()){
                Text(value:computed(move||pad.discount_notice.get()),style:css!(font_size:px(15),color:hex(SECONDARY_LABEL)))
            }
        }
    }
}

#[component]
pub(crate) fn menu_link(pad: Pad, open: RwSignal<bool>) -> Element {
    let label = computed(move || {
        let name = pad
            .store
            .current()
            .map_or_else(|| "店舗未指定".to_owned(), |shop| shop.name);
        format!("割引管理　{name}　›")
    });
    render! {
        View(style: row_style(), on_tap: move |_| {
            pad.load_discounts();
            open.set(true);
        }) {
            Text(value: label, style: css!(font_size: px(17), color: hex(TINT)))
        }
    }
}

#[component]
pub(crate) fn manager(pad: Pad, open: RwSignal<bool>, back_label: &'static str) -> Element {
    let original_shop = pad.shop();
    effect(move || {
        if pad.shop() != original_shop {
            open.set(false);
        }
    });
    let editing = signal(None::<Rule>);
    let store = pad
        .store
        .current_untracked()
        .map_or_else(|| "店舗未指定".into(), |s| s.name);
    let title = signal(format!("{store} の割引"));
    let create = move || {
        if pad.catalog.with_untracked(Option::is_some) {
            editing.set(Some(Rule {
                active: true,
                kind: "fixed".into(),
                scope: "all".into(),
                ..Rule::default()
            }));
        }
    };
    render! {
        View(style:screen_style().background_color(hex(SYSTEM_BACKGROUND))){
            Show(when:move||editing.with(Option::is_none)){
                NavBar(
                    title: "割引の管理",
                    back_label: back_label,
                    on_back: move |_| open.set(false),
                    action_label: "新規".to_owned(),
                    on_action: move |_| create(),
                )
                ScrollView(style:scroll_style()){
                    View(style:scroll_content_style()){
                        SectionHeader(title:computed(move||title.get()))
                        Show(when:move||pad.catalog.with(Option::is_none)){
                            View(style:row_style(),on_tap:move |_|pad.load_discounts()){
                                Text(value:computed(move||if pad.discount_error.get().is_empty(){"読み込み中…".to_string()}else{pad.discount_error.get()}),style:css!(font_size:px(16),color:hex(TINT)))
                            }
                        }
                        Show(when:move||pad.catalog.with(Option::is_some)){
                            View(style:group_style()){
                                ForEach(
                                    each:move||pad.catalog.with(|c|c.as_ref().map(|c|c.rules.clone()).unwrap_or_default()),
                                    key:|r:&Rule|(r.id.clone(),r.revision),
                                    children:move|r:ReadSignal<Rule>|{
                                        let rule=r.get_untracked();
                                        let label=format!("{}　{}",rule.name,if rule.active{"有効"}else{"停止中"});
                                        let details=pad.catalog.with_untracked(|c|c.as_ref().map(|c|c.summary(&rule)).unwrap_or_default());
                                        render!{
                                            View(style:row_style(),on_tap:move |_|editing.set(Some(r.get_untracked()))){
                                                Text(value:label,style:css!(font_size:px(17),color:hex(LABEL)))
                                                Text(value:details,style:css!(font_size:px(14),color:hex(SECONDARY_LABEL)))
                                            }
                                        }
                                    },
                                )
                                View(style:row_style(),on_tap:move |_|create()){
                                    Text(value:"＋ 割引を登録",style:css!(font_size:px(17),color:hex(TINT)))
                                }
                            }
                        }
                        View(style:css!(height:px(TAB_BAR_SPACE)))
                    }
                }
            }
            Show(when:move||editing.with(Option::is_some)){
                Editor(pad:pad,rule:editing.get_untracked().unwrap_or_default(),on_close:move |_|editing.set(None))
            }
        }
    }
}

fn toggle(keys: &mut Vec<String>, id: String) {
    if keys.contains(&id) {
        keys.retain(|v| *v != id)
    } else {
        keys.push(id)
    }
}
#[component]
fn picker(
    choices: Signal<Vec<Choice>>,
    selected: RwSignal<Vec<String>>,
    placeholder: &'static str,
) -> Element {
    let query = signal(String::new());
    let expanded = signal(false);
    let visible = computed(move || {
        let query = query.get();
        let mut list = choices.get();
        for id in selected.get() {
            if !list.iter().any(|p| p.id == id) {
                list.push(Choice {
                    id,
                    name: "登録解除済み（タップして外す）".to_owned(),
                    ..Choice::default()
                })
            }
        }
        list.retain(|c| search::matches(&query, &c.name));
        list
    });
    render! {
        View(style:group_style()){
            View(style:form_row_style()){
                Input(text:query,placeholder:placeholder,return_key:ReturnKey::Done,style:glass_input_style())
            }
            Show(when:move||visible.with(Vec::is_empty)){Notice(message:"候補がありません")}
            ForEach(
                each:move || {
                    let mut list = visible.get();
                    if !expanded.get() && query.get().trim().is_empty() {
                        list.truncate(8);
                    }
                    list
                },
                key:|p:&Choice|p.id.clone(),
                children:move|p:ReadSignal<Choice>|{
                    let checked=computed(move||selected.with(|keys|keys.contains(&p.get().id)));
                    render!{
                        View(style:row_style(),on_tap:move |_|selected.update(|keys|toggle(keys,p.get_untracked().id))){
                            Text(value:computed(move||format!("{} {}",if checked.get(){"✓"}else{"　"},p.get().name)),style:computed(move||css!(font_size:px(16),color:hex(if checked.get(){TINT}else{LABEL}))))
                        }
                    }
                },
            )
            Show(when:move || visible.with(|list|list.len()>8) && query.get().trim().is_empty()){
                View(style:row_style(),on_tap:move |_|expanded.update(|v| *v=!*v)){
                    Text(value:computed(move || if expanded.get(){"折りたたむ".to_owned()}else{format!("全{}件を表示",visible.with(Vec::len))}),style:css!(font_size:px(16),color:hex(TINT)))
                }
            }
        }
    }
}
fn number(text: &str) -> Option<i64> {
    text.trim()
        .replace([',', '，'], "")
        .chars()
        .map(|c| {
            if ('０'..='９').contains(&c) {
                char::from_u32(c as u32 - '０' as u32 + '0' as u32).unwrap_or(c)
            } else {
                c
            }
        })
        .collect::<String>()
        .parse::<i64>()
        .ok()
}
fn validate(r: &Rule) -> Result<(), String> {
    if r.name.trim().is_empty()
        || r.name.chars().any(char::is_control)
        || r.name.chars().count() > 60
    {
        return Err("割引名を60文字以内で入力してください".into());
    }
    if !(1..=1_000_000_000).contains(&r.value) || r.kind == "percent" && r.value > 100 {
        return Err("金額は1円以上、割引率は1〜100%で入力してください".into());
    }
    if !(0..=1_000_000_000).contains(&r.minimum_yen) {
        return Err("最低額は0円以上の整数で入力してください".into());
    }
    if r.targets.len() > 500 || r.excluded_products.len() > 500 {
        return Err("対象と除外はそれぞれ500件まで選べます".into());
    }
    if r.scope != "all" && r.targets.is_empty() {
        return Err("対象を選んでください".into());
    }
    if r.scope == "product" && r.targets.iter().any(|id| r.excluded_products.contains(id)) {
        return Err("対象と除外に同じ商品があります".into());
    }
    Ok(())
}
#[component]
fn editor(pad: Pad, rule: Rule, on_close: Callback<()>) -> Element {
    let name = signal(rule.name.clone());
    let kind = signal(usize::from(rule.kind == "percent"));
    let value = signal(if rule.value > 0 {
        rule.value.to_string()
    } else {
        String::new()
    });
    let minimum = signal(rule.minimum_yen.to_string());
    let scope = signal(
        SCOPES
            .iter()
            .position(|s| *s == rule.scope)
            .unwrap_or_default(),
    );
    let status = signal(usize::from(!rule.active));
    let targets = signal(rule.targets.clone());
    let excluded = signal(rule.excluded_products.clone());
    let old = std::cell::Cell::new(scope.get_untracked());
    effect(move || {
        let now = scope.get();
        if old.replace(now) != now {
            targets.set(Vec::new());
        }
    });
    let busy = signal(false);
    let error = signal(String::new());
    let title = if rule.id.is_empty() {
        "割引の登録"
    } else {
        "割引の編集"
    };
    let original = signal(rule.clone());
    let draft = computed(move || Rule {
        name: name.get().trim().to_owned(),
        active: status.get() == 0,
        kind: if kind.get() == 0 { "fixed" } else { "percent" }.to_owned(),
        value: number(&value.get()).unwrap_or(0),
        minimum_yen: if minimum.get().trim().is_empty() {
            0
        } else {
            number(&minimum.get()).unwrap_or(-1)
        },
        scope: SCOPES[scope.get()].to_owned(),
        targets: targets.get(),
        excluded_products: excluded.get(),
        ..original.get()
    });
    let save = Callback::new(move |_: ()| {
        if busy.get_untracked() {
            return;
        }
        let Some(current) = pad.tenant.get_untracked() else {
            return;
        };
        let rule = draft.get_untracked();
        if let Err(msg) = validate(&rule) {
            return error.set(msg);
        }
        let body = json!(rule);
        let shop = pad.shop();
        if pad
            .catalog
            .with_untracked(|c| c.as_ref().is_none_or(|c| c.store_id != shop))
        {
            return error.set("店舗が変わりました。割引を開き直してください".into());
        }
        let store = shop.clone();
        let generation = pad.catalog_generation.get_untracked();
        busy.set(true);
        error.set(String::new());
        spawn_local(async move {
            let result = authed(pad.token, move |token| {
                api::counter_discounts(token, &current, &store, Some(&body))
            })
            .await;
            if generation != pad.catalog_generation.get_untracked() {
                return;
            }
            busy.set(false);
            match result.and_then(|v| decode(v, &shop)) {
                Ok(c) => {
                    pad.catalog.set(Some(c));
                    on_close.call();
                }
                Err(message) => error.set(message),
            }
        });
    });
    render! {
        View(style:screen_style()){

            NavBar(title:title,back_label:"戻る",on_back:move |_|if !busy.get_untracked(){on_close.call()},action_label:"保存".to_owned(),on_action:move |_|save.call())
            ScrollView(style:scroll_style()){
                View(style:scroll_content_style()){
                    Show(when:move||!error.get().is_empty()){ErrorNotice(message:computed(move||error.get()))}
                    SectionHeader(title:"割引名")
                    View(style:group_style()){View(style:form_row_style()){Input(text:name,placeholder:"例　ドリンク割",style:glass_input_style(),return_key:ReturnKey::Done)}}
                    SectionHeader(title:"利用状態")
                    SegmentedControl(labels:vec!["有効","停止"],selected:status)
                    SectionHeader(title:"値引き方法 ・ 対象の合計に1回")
                    SegmentedControl(labels:vec!["定額（円）","定率（%）"],selected:kind)
                    View(style:group_style()){View(style:form_row_style()){Input(text:value,placeholder:"値引き額・割引率",keyboard_type:KeyboardType::Number,style:glass_input_style())}}
                    SectionHeader(title:"対象商品の最低合計額（円）")
                    View(style:group_style()){View(style:form_row_style()){Input(text:minimum,placeholder:"0で制限なし",keyboard_type:KeyboardType::Number,style:glass_input_style())}}
                    SectionHeader(title:"割引の対象 ・ 複数選択可")
                    SegmentedControl(labels:LABELS.to_vec(),selected:scope)
                    Show(when:move||scope.get()!=0){
                        Picker(choices:computed(move||pad.catalog.with(|c|c.as_ref().map(|c|c.choices(SCOPES[scope.get()]).to_vec()).unwrap_or_default())),selected:targets,placeholder:"対象を検索")
                    }
                    SectionHeader(title:"除外する商品（任意）")
                    Picker(choices:computed(move||pad.catalog.with(|c|c.as_ref().map(|c|c.products.clone()).unwrap_or_default())),selected:excluded,placeholder:"除外する商品を検索")
                    SectionHeader(title:"内容を確認")
                    Show(when: move || draft.with(|r| r.scope != "variant")) {
                        Text(
                            value: computed(move || pad.catalog.with(|c| {
                                c.as_ref().map(|c| c.preview(&draft.get())).unwrap_or_default()
                            })),
                            style: css!(font_size: px(15), color: hex(SECONDARY_LABEL)),
                        )
                    }
                    View(style:row_style()){
                        Text(value:computed(move||pad.catalog.with(|c|c.as_ref().map(|c|c.summary(&draft.get())).unwrap_or_default())),style:css!(font_size:px(15),color:hex(LABEL)))
                        Show(when:move||!error.get().is_empty()){ErrorNotice(message:computed(move||error.get()))}
                        View(style:computed(move||button_style(TINT,!busy.get())),on_tap:move |_|save.call()){
                            Text(value:computed(move||if busy.get(){"保存中…"}else{"保存"}.to_owned()),style:button_text_style())
                        }
                    }
                    View(style:css!(height:px(TAB_BAR_SPACE+100.0)))
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    pub(super) fn fixture() -> (Catalog, Vec<CartLine>) {
        let catalog = decode(json!({
            "storeId":"","categories":[],"variants":[],
            "products":[{"id":"prod_latte","storefrontId":"pd_latte","name":"ラテ","categoryId":"drink"},
                        {"id":"cake","name":"ケーキ","categoryId":"food"}],
            "rules":[
                {"id":"drink","revision":2,"active":true,"name":"ドリンク","scope":"category","targets":["drink"],"excludedProducts":[],"kind":"percent","value":15,"minimumYen":900},
                {"id":"all","revision":1,"active":true,"name":"全品","scope":"all","targets":[],"excludedProducts":[],"kind":"fixed","value":200,"minimumYen":0}
            ]
        }), "").unwrap();
        let lines = vec![
            CartLine {
                product_id: "pd_latte".into(),
                quantity: 2,
                unit_price: 501,
                variant_id: Some("large".into()),
                ..Default::default()
            },
            CartLine {
                product_id: "cake".into(),
                quantity: 1,
                unit_price: 400,
                ..Default::default()
            },
        ];
        (catalog, lines)
    }

    #[test]
    fn preview_uses_eligible_subtotal_and_master_ids() {
        let (catalog, mut lines) = fixture();
        let mut rule = catalog.rules[0].clone();
        assert_eq!(catalog.preview(&rule), "対象1件　ラテ");
        assert_eq!(catalog.quote(&rule, &lines), Ok((1002, 150)));
        lines[0].quantity = 1;
        assert!(catalog.quote(&rule, &lines).is_err());
        rule.minimum_yen = 0;
        rule.scope = "variant".into();
        rule.targets = vec!["large".into()];
        assert_eq!(catalog.quote(&rule, &lines), Ok((501, 75)));
        rule.excluded_products = vec!["prod_latte".into()];
        assert!(catalog.quote(&rule, &lines).is_err());
        rule.excluded_products.clear();
        rule.scope = "product".into();
        rule.targets = vec!["prod_latte".into()];
        rule.kind = "fixed".into();
        rule.value = 600;
        assert_eq!(catalog.quote(&rule, &lines), Ok((501, 501)));
        lines[0].product_id = "prod_latte".into();
        assert_eq!(catalog.quote(&rule, &lines), Ok((501, 501)));
    }

    #[test]
    fn editor_accepts_full_width_numbers_and_rejects_invalid_rules() {
        let (catalog, _) = fixture();
        let mut rule = catalog.rules[0].clone();
        rule.minimum_yen = number("１，０００").unwrap();
        assert_eq!(rule.minimum_yen, 1000);
        assert!(validate(&rule).is_ok());
        rule.value = 101;
        assert!(validate(&rule).is_err());
        rule.value = 10;
        rule.targets.clear();
        assert!(validate(&rule).is_err());
        rule.scope = "product".into();
        rule.targets = vec!["cake".into()];
        rule.excluded_products = rule.targets.clone();
        assert!(validate(&rule).is_err());
    }

    #[test]
    fn replaces_only_on_confirmation_and_rechecks_changes() {
        let runtime =
            whisker::runtime::RuntimeContext::new(whisker::runtime::RuntimeWakeHandle::new(|| {}));
        runtime.enter(|| {
            let home = whisker::Owner::new(None);
            home.with(|| {
                let (token, tenant) = (signal(None), signal(None));
                let pad = Pad::new(token, tenant, OrderStore::new(token, tenant));
                let (mut catalog, mut lines) = fixture();
                pad.catalog.set(Some(catalog.clone()));
                pad.cart.set(lines.clone());
                pad.select("drink", false);
                let body = pad.discount_body().unwrap().unwrap();
                assert_eq!(body["revision"], 2);
                assert_eq!(body["subtotalYen"], 1402);
                assert_eq!(body["discountYen"], 150);
                pad.select("all", false);
                pad.select("all", false);
                assert_eq!(pad.discount_amount(), 150);
                pad.select("all", true);
                assert_eq!(pad.discount_amount(), 200);
                catalog.rules[1].revision += 1;
                pad.catalog.set(Some(catalog));
                assert!(pad.discount_body().is_err());
                pad.sync_selection();
                assert!(pad.discount.get().is_none());
                pad.select("drink", false);
                lines[0].quantity = 1;
                pad.cart.set(lines);
                pad.sync_selection();
                assert_eq!(pad.discount_body().unwrap(), None);
                assert!(!pad.discount_notice.get().is_empty());
            });
            home.dispose();
        });
    }
}

#[cfg(test)]
#[path = "discount_ui_tests.rs"]
mod ui;
