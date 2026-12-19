//! 選択肢セットを作る・直す・消す画面（メニュー編集の「セットを作る・直す」から開く）。
//!
//! 「コーヒー」なら「サイズ（ショート・トール +50円）」と「ショット追加 +60円」、
//! 「ジュース」なら「サイズ（トールのみ）」のように、何品にも同じ選択肢をまとめておく。
//! メニュー編集でセットを当てると、そのメニューにセットの選択肢が付く。セットを直すと、
//! 当てているメニューすべての選択肢が変わる。消しても、当てていたメニューの選択肢は
//! そのメニューだけのものとして残る（お客さまの画面は変わらない）。
//!
//! 選択肢の入力欄はメニュー編集と同じ部品を使う。

use serde_json::{Value, json};

use super::*;
use crate::menu_editor::{
    ChoiceGroup, ChoiceGroupsForm, choice_groups, choices_body, preset_summary,
};
use crate::staff::{button_style, button_text_style};

/// 一覧の 1 行に出す「サイズ：ショート／トール +50円 ・ ショット追加：…」。
fn summary_of(preset: &Value) -> String {
    choice_groups(&preset["optionGroups"])
        .map(|groups| {
            groups
                .iter()
                .map(preset_summary)
                .collect::<Vec<_>>()
                .join(" ・ ")
        })
        .unwrap_or_default()
}

/// 当てているメニューの数の言い方。
fn usage_of(preset: &Value) -> String {
    match preset["productCount"].as_u64().unwrap_or_default() {
        0 => "まだどのメニューにも当てていません".to_owned(),
        count => format!("{count} 品に当てています"),
    }
}

/// 保存で送る本文。足りない入力は、画面に出す文言で断る。
fn save_body(name: &str, groups: &[ChoiceGroup]) -> Result<Value, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("セットの名前を入力してください（例：コーヒー）".into());
    }
    if groups.is_empty() {
        return Err("選択肢のまとまりを 1 つ以上足してください".into());
    }
    Ok(json!({ "name": name, "optionGroups": choices_body(groups)? }))
}

#[component]
pub fn option_preset_editor(
    token: RwSignal<Option<String>>,
    tenant: RwSignal<Option<Tenant>>,
    on_close: Callback<()>,
) -> Element {
    let presets = signal(None::<Vec<Value>>);
    let error = signal(String::new());
    // 直しているセット。`Some(Null)` は新しく作る。
    let editing = signal(None::<Value>);
    let load = Callback::new(move |_: ()| {
        let Some(current) = tenant.get_untracked() else {
            return;
        };
        error.set(String::new());
        spawn_local(async move {
            let result = authed(token, move |access| {
                api::fetch_option_presets(access, &current)
            })
            .await;
            match result {
                Ok(list) => {
                    presets.set(Some(list["items"].as_array().cloned().unwrap_or_default()))
                }
                Err(message) => error.set(message),
            }
        });
    });
    load.call();

    render! {
        View(style: screen_style().background_color(hex(SYSTEM_BACKGROUND))) {
            NavBar(
                title: "選択肢セット",
                back_label: "戻る",
                on_back: move |_| on_close.call(),
                action_label: "追加".to_owned(),
                on_action: move |_| editing.set(Some(Value::Null)),
            )
            Show(when: move || editing.with(Option::is_some)) {
                View(
                    style: css!(
                        position: PositionKind::Absolute,
                        top: px(0),
                        bottom: px(0),
                        left: px(0),
                        right: px(0),
                        display: Display::Flex,
                        flex_direction: FlexDirection::Column,
                    )
                    .z_index(10),
                ) {
                    PresetForm(
                        token: token,
                        tenant: tenant,
                        preset: editing.get_untracked().unwrap_or_default(),
                        on_close: move |_| editing.set(None),
                        on_saved: move |_| {
                            editing.set(None);
                            load.call();
                        },
                    )
                }
            }
            ScrollView(style: scroll_style()) {
                View(style: scroll_content_style()) {
                    Show(when: move || !error.get().is_empty()) {
                        ErrorNotice(message: computed(move || error.get()))
                    }
                    Show(when: move || presets.with(Option::is_none) && error.get().is_empty()) {
                        Notice(message: "セットを読み込んでいます…")
                    }
                    SectionHeader(title: "コーヒー・ジュースなど、何品にも同じ選択肢をまとめます")
                    Show(when: move || presets.with(|list| list.as_ref().is_some_and(Vec::is_empty))) {
                        Text(
                            value: "まだセットがありません。右上の「追加」から作れます。",
                            style: css!(color: hex(SECONDARY_LABEL), font_size: px(15), padding: (px(8), px(16))),
                        )
                    }
                    View(style: group_style()) {
                        ForEach(
                            each: move || presets.get().unwrap_or_default(),
                            key: |preset: &Value| preset["id"].as_str().unwrap_or_default().to_owned(),
                            children: move |preset: ReadSignal<Value>| {
                                let preset = preset.get_untracked();
                                let name = preset["name"].as_str().unwrap_or_default().to_owned();
                                let usage = usage_of(&preset);
                                let summary = summary_of(&preset);
                                render! {
                                    View(
                                        style: form_row_style()
                                            .flex_direction(FlexDirection::Column)
                                            .padding((px(12), px(16)))
                                            .border_bottom(hairline()),
                                        on_tap: move |_| editing.set(Some(preset.clone())),
                                    ) {
                                        Text(value: name, style: css!(color: hex(LABEL), font_size: px(17)))
                                        Text(value: summary, style: css!(color: hex(LABEL), font_size: px(14), padding: (px(4), px(0), px(0), px(0))))
                                        Text(value: usage, style: css!(color: hex(SECONDARY_LABEL), font_size: px(13), padding: (px(4), px(0), px(0), px(0))))
                                    }
                                }
                            },
                        )
                    }
                    Text(
                        value: "メニューの編集画面の「選択肢セット」で、メニューに当てます。",
                        style: css!(color: hex(SECONDARY_LABEL), font_size: px(13), padding: (px(8), px(16), px(0), px(16))),
                    )
                    View(style: css!(height: px(TAB_BAR_SPACE)))
                }
            }
        }
    }
}

/// 1 つのセットを作る・直す。
#[component]
fn preset_form(
    token: RwSignal<Option<String>>,
    tenant: RwSignal<Option<Tenant>>,
    /// 直すセット。`Null` なら新しく作る。
    preset: Value,
    on_close: Callback<()>,
    on_saved: Callback<()>,
) -> Element {
    let id = preset["id"].as_str().unwrap_or_default().to_owned();
    let is_new = id.is_empty();
    let used = preset["productCount"].as_u64().unwrap_or_default();
    let name = signal(preset["name"].as_str().unwrap_or_default().to_owned());
    let initial = if is_new {
        Ok(Vec::new())
    } else {
        choice_groups(&preset["optionGroups"])
    };
    let error = signal(initial.as_ref().err().cloned().unwrap_or_default());
    let choices = signal(initial.ok());
    let no_presets = signal(Vec::<(String, String)>::new());
    let busy = signal(false);
    let confirming_delete = signal(false);

    let save_id = id.clone();
    let save = Callback::new(move |_: ()| {
        if busy.get_untracked() {
            return;
        }
        let (Some(current), Some(groups)) = (tenant.get_untracked(), choices.get_untracked())
        else {
            return;
        };
        let body = match save_body(&name.get_untracked(), &groups) {
            Ok(body) => body,
            Err(message) => return error.set(message),
        };
        busy.set(true);
        error.set(String::new());
        let id = save_id.clone();
        spawn_local(async move {
            let result = authed(token, move |access| {
                let id = (!id.is_empty()).then_some(id.as_str());
                api::save_option_preset(access, &current, id, &body)
            })
            .await;
            busy.set(false);
            match result {
                Ok(_) => on_saved.call(),
                Err(message) => error.set(message),
            }
        });
    });

    let delete_id = id.clone();
    let delete = Callback::new(move |_: ()| {
        if busy.get_untracked() {
            return;
        }
        let Some(current) = tenant.get_untracked() else {
            return;
        };
        busy.set(true);
        error.set(String::new());
        let id = delete_id.clone();
        spawn_local(async move {
            let result = authed(token, move |access| {
                api::delete_option_preset(access, &current, &id)
            })
            .await;
            busy.set(false);
            match result {
                Ok(()) => on_saved.call(),
                Err(message) => {
                    confirming_delete.set(false);
                    error.set(message);
                }
            }
        });
    });

    render! {
        View(style: screen_style().background_color(hex(SYSTEM_BACKGROUND))) {
            NavBar(
                title: if is_new { "セットを作る" } else { "セットを直す" },
                back_label: "キャンセル",
                on_back: move |_| {
                    if !busy.get_untracked() {
                        on_close.call();
                    }
                },
                action_label: "保存".to_owned(),
                on_action: move |_| save.call(),
            )
            ScrollView(style: scroll_style()) {
                View(style: scroll_content_style()) {
                    Show(when: move || busy.get()) {
                        Notice(message: "送信中…")
                    }
                    Show(when: move || !error.get().is_empty()) {
                        ErrorNotice(message: computed(move || error.get()))
                    }
                    SectionHeader(title: "セットの名前")
                    View(style: group_style()) {
                        View(style: form_row_style()) {
                            Input(
                                text: name,
                                placeholder: "例：コーヒー",
                                return_key: ReturnKey::Done,
                                auto_focus: is_new,
                                style: css!(height: px(48), font_size: px(17), color: hex(LABEL)),
                            )
                        }
                    }
                    SectionHeader(title: "選択肢（サイズ、ショット追加など）")
                    Show(when: move || choices.with(Option::is_some)) {
                        ChoiceGroupsForm(choices: choices, preset_names: no_presets)
                    }
                    Show(when: move || used > 0) {
                        Text(
                            value: format!("保存すると、このセットを当てている {used} 品の選択肢がすべてこの中身になります。"),
                            style: css!(color: hex(SECONDARY_LABEL), font_size: px(13), padding: (px(8), px(16), px(0), px(16))),
                        )
                    }
                    View(style: css!(padding: (px(24), px(16), px(0), px(16)))) {
                        View(
                            style: computed(move || button_style(TINT, !busy.get())),
                            on_tap: move |_| save.call(),
                        ) {
                            Text(value: "保存", style: button_text_style())
                        }
                    }
                    Show(when: move || !is_new) {
                        View(style: css!(padding: (px(16), px(16), px(0), px(16)))) {
                            View(
                                style: computed(move || button_style(RED, !busy.get())),
                                on_tap: move |_| {
                                    if confirming_delete.get_untracked() {
                                        delete.call();
                                    } else {
                                        confirming_delete.set(true);
                                    }
                                },
                            ) {
                                Text(
                                    value: computed(move || if confirming_delete.get() {
                                        "もう一度押すと消します".to_owned()
                                    } else {
                                        "このセットを消す".to_owned()
                                    }),
                                    style: button_text_style(),
                                )
                            }
                        }
                        Text(
                            value: "消しても、当てていたメニューの選択肢はそのまま残ります（そのメニューだけの選択肢になります）。",
                            style: css!(color: hex(SECONDARY_LABEL), font_size: px(13), padding: (px(8), px(16), px(0), px(16))),
                        )
                    }
                    View(style: css!(height: px(TAB_BAR_SPACE)))
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn coffee() -> Value {
        json!({
            "id": "opp_coffee",
            "name": "コーヒー",
            "productCount": 3,
            "optionGroups": [
                {"id": "oppg_size", "name": "サイズ", "selectionType": "single", "minSelect": 1, "maxSelect": 1,
                 "options": [{"id": "oppo_s", "name": "ショート", "priceDelta": 0},
                             {"id": "oppo_t", "name": "トール", "priceDelta": 50}]},
                {"id": "oppg_shot", "name": "ショット追加", "selectionType": "multiple", "minSelect": 0, "maxSelect": 1,
                 "options": [{"id": "oppo_shot", "name": "エスプレッソショット", "priceDelta": 60}]}
            ]
        })
    }

    #[test]
    fn the_list_says_what_is_inside_and_where_it_is_used() {
        assert_eq!(
            summary_of(&coffee()),
            "サイズ：ショート／トール +50円 ・ ショット追加：エスプレッソショット +60円"
        );
        assert_eq!(usage_of(&coffee()), "3 品に当てています");
        assert_eq!(usage_of(&json!({})), "まだどのメニューにも当てていません");
    }

    #[test]
    fn saving_keeps_the_ids_so_the_menus_follow() {
        let groups = choice_groups(&coffee()["optionGroups"]).unwrap();
        let body = save_body(" コーヒー ", &groups).unwrap();
        assert_eq!(body["name"], "コーヒー");
        assert_eq!(body["optionGroups"][0]["id"], "oppg_size");
        assert_eq!(body["optionGroups"][0]["options"][1]["id"], "oppo_t");
        assert_eq!(body["optionGroups"][0]["options"][1]["priceDelta"], 50);
        assert_eq!(body["optionGroups"][0]["minSelect"], 1);
        assert_eq!(body["optionGroups"][1]["selectionType"], "multiple");
    }

    #[test]
    fn a_preset_needs_a_name_and_a_group() {
        let groups = choice_groups(&coffee()["optionGroups"]).unwrap();
        assert!(save_body(" ", &groups).is_err());
        assert!(save_body("コーヒー", &[]).is_err());
    }
}
