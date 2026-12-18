//! 注文ボードの段階を決める画面（desktop の OrderBoardStages の段階の部分と同じ操作）。
//!
//! 段階の名前・並び・それぞれが注文のどの状態にあたるかを変える。品目のまとめ
//! （ドリンク・フード）はここでは扱わず、送らない（Field にあるまとめがそのまま残る）。

use serde_json::Value;

use super::*;
use crate::board::{self, BoardStage, STATUSES};
use crate::staff::{chip_style, chip_text_style};

fn field_style() -> Css {
    css!(
        height: px(48),
        font_size: px(17),
        padding_right: px(16),
        background_color: Color::rgba(0, 0, 0, 0.0),
        color: hex(LABEL),
    )
}

fn row_style() -> Css {
    form_row_style()
        .flex_direction(FlexDirection::Row)
        .align_items(AlignItems::Center)
}

/// 段階 1 つを書き換える。
fn edit_stage(
    stages: RwSignal<Option<Vec<BoardStage>>>,
    id: &str,
    edit: impl FnOnce(&mut BoardStage),
) {
    stages.update(|list| {
        if let Some(stage) = list.iter_mut().flatten().find(|stage| stage.id == id) {
            edit(stage);
        }
    });
}

/// 段階を 1 つ上（-1）か下（+1）へ動かす。
fn move_stage(stages: RwSignal<Option<Vec<BoardStage>>>, id: &str, by: isize) {
    stages.update(|list| {
        let Some(list) = list else { return };
        let Some(from) = list.iter().position(|stage| stage.id == id) else {
            return;
        };
        let to = from as isize + by;
        if to >= 0 && (to as usize) < list.len() {
            list.swap(from, to as usize);
        }
    });
}

/// 「お渡し済み」の手前に、ひとつ前と同じ状態の段階を足す（順が戻らない）。名前は入れてもらう。
fn add_stage(list: &mut Vec<BoardStage>) {
    let at = list.len().saturating_sub(1).max(1).min(list.len());
    let status = list
        .get(at.saturating_sub(1))
        .map_or_else(|| "placed".to_owned(), |stage| stage.status.clone());
    let id = board::new_stage_id(list);
    list.insert(
        at,
        BoardStage {
            id,
            label: String::new(),
            status,
        },
    );
}

#[component]
pub fn stage_editor(
    token: RwSignal<Option<String>>,
    tenant: RwSignal<Option<Tenant>>,
    on_close: Callback<()>,
    /// 保存した設定（GET /v1/order-board と同じ形）。
    on_saved: Callback<Value>,
) -> Element {
    // 読み込みが終わるまで None。
    let stages = signal(None::<Vec<BoardStage>>);
    // iPad の左の一覧の下「今日」に出す項目。
    let summary = signal(Vec::<String>::new());
    let revision = signal(0_i64);
    let busy = signal(false);
    let error = signal(String::new());
    let keyboard = signal(0.0_f32);
    let problem = computed(move || {
        stages.with(|list| {
            list.as_deref()
                .and_then(board::stages_problem)
                .map(str::to_owned)
                .unwrap_or_default()
        })
    });

    let load = Callback::new(move |_: ()| {
        let Some(current) = tenant.get_untracked() else {
            return;
        };
        error.set(String::new());
        spawn_local(async move {
            let result = authed(token, move |access| {
                api::fetch_order_board(access, &current)
            })
            .await;
            match result {
                Ok(settings) => {
                    revision.set(settings["revision"].as_i64().unwrap_or(0));
                    summary.set(board::summary_items(&settings));
                    stages.set(Some(board::board_stages(&settings)));
                }
                Err(message) => error.set(message),
            }
        });
    });
    load.call();

    let save = Callback::new(move |_: ()| {
        if busy.get_untracked() {
            return;
        }
        let Some(current) = tenant.get_untracked() else {
            return;
        };
        let Some(list) = stages.get_untracked() else {
            return;
        };
        if let Some(message) = board::stages_problem(&list) {
            return error.set(message.to_owned());
        }
        let body = board::save_body(&list, revision.get_untracked(), &summary.get_untracked());
        busy.set(true);
        error.set(String::new());
        spawn_local(async move {
            let for_cache = current.clone();
            let result = authed(token, move |access| {
                api::save_order_board(access, &current, &body)
            })
            .await;
            busy.set(false);
            match result {
                Ok(settings) if settings.is_object() => {
                    cache::put(&for_cache, board::BOARD_PATH, &settings);
                    on_saved.run(settings);
                }
                Ok(_) => error.set("応答の形が想定と違います".to_owned()),
                Err(message) => error.set(format!(
                    "{message}。ほかの端末で変えた場合は、いったん閉じて開き直してください。"
                )),
            }
        });
    });

    render! {
        View(style: screen_style().background_color(hex(SYSTEM_BACKGROUND))) {
            NavBar(
                title: "注文ボードの設定",
                back_label: "キャンセル",
                on_back: move |_| {
                    if !busy.get_untracked() {
                        on_close.call();
                    }
                },
                action_label: "保存".to_owned(),
                on_action: move |_| save.call(),
            )
            KeyboardObserver(on_change: move |height: f32| keyboard.set(height))
            ScrollView(style: scroll_style()) {
                View(style: scroll_content_style()) {
                    Text(
                        value: "注文が進む段階の名前と数を決めます。段階ごとに、注文のどの状態にあたるかを選んでください。パソコン版・注文状況・厨房モニターにも同じ段階が出ます。",
                        style: css!(color: hex(SECONDARY_LABEL), font_size: px(14), padding: (px(8), px(16), px(4), px(16))),
                    )
                    Show(when: move || busy.get()) {
                        Notice(message: "保存しています…")
                    }
                    Show(when: move || !error.get().is_empty()) {
                        ErrorNotice(message: computed(move || error.get()))
                    }
                    Show(when: move || stages.with(Option::is_none) && error.get().is_empty()) {
                        Notice(message: "段階を読み込んでいます…")
                    }
                    Show(when: move || stages.with(Option::is_none) && !error.get().is_empty()) {
                        View(
                            style: css!(display: Display::Flex, flex_direction: FlexDirection::Row, padding: (px(0), px(16))),
                        ) {
                            View(style: chip_style(false), on_tap: move |_| load.call()) {
                                Text(value: "もう一度読み込む", style: chip_text_style(false))
                            }
                        }
                    }
                    Show(when: move || stages.with(Option::is_some)) {
                        View(style: css!(display: Display::Flex, flex_direction: FlexDirection::Column, gap: px(12), padding_top: px(8))) {
                            ForEach(
                                each: move || stages.get().unwrap_or_default(),
                                key: |stage: &BoardStage| stage.id.clone(),
                                children: move |stage: ReadSignal<BoardStage>| {
                                    render! { StageCard(stages: stages, stage: stage.get_untracked()) }
                                },
                            )
                            Show(when: move || stages.with(|list| list.as_ref().is_some_and(|l| l.len() < 10))) {
                                View(
                                    style: css!(display: Display::Flex, flex_direction: FlexDirection::Row, padding: (px(0), px(16))),
                                ) {
                                    View(
                                        style: chip_style(false),
                                        on_tap: move |_| stages.update(|list| {
                                            if let Some(list) = list {
                                                add_stage(list);
                                            }
                                        }),
                                    ) {
                                        Text(value: "＋ 段階を足す", style: chip_text_style(false))
                                    }
                                }
                            }
                            Show(when: move || !problem.get().is_empty()) {
                                Text(
                                    value: computed(move || problem.get()),
                                    style: css!(color: hex(RED), font_size: px(14), padding: (px(0), px(16))),
                                )
                            }
                            SummaryChoice(summary: summary)
                        }
                    }
                    // キーボードとタブの帯に隠れないだけの余白。
                    View(style: computed(move || css!(height: px(keyboard.get().max(0.0) + TAB_BAR_SPACE))))
                }
            }
        }
    }
}

/// iPad の左の一覧の下「今日」に出す項目を、押して出す・出さないを切り替える。会社ごとに保存する。
#[component]
fn summary_choice(summary: RwSignal<Vec<String>>) -> Element {
    render! {
        View(style: css!(display: Display::Flex, flex_direction: FlexDirection::Column, gap: px(8), padding: (px(16), px(16), px(0), px(16)))) {
            Text(
                value: "今日の集計に出す項目",
                style: css!(color: hex(LABEL), font_size: px(17), font_weight: FontWeight::Numeric(600)),
            )
            Text(
                value: "iPad の注文ボードの左下に出す数字を選びます。会社のすべての端末に同じように出ます。",
                style: css!(color: hex(SECONDARY_LABEL), font_size: px(14)),
            )
            View(style: css!(display: Display::Flex, flex_direction: FlexDirection::Row, flex_wrap: FlexWrap::Wrap, gap: px(8))) {
                ForEach(
                    each: move || board::SUMMARY_ITEMS.to_vec(),
                    key: |item: &(&'static str, &'static str)| item.0,
                    children: move |item: ReadSignal<(&'static str, &'static str)>| {
                        let (key, label) = item.get_untracked();
                        let on = computed(move || summary.with(|list| list.iter().any(|k| k == key)));
                        render! {
                            View(
                                style: computed(move || chip_style(on.get())),
                                on_tap: move |_| summary.update(|list| toggle_summary(list, key)),
                            ) {
                                Text(value: label, style: computed(move || chip_text_style(on.get())))
                            }
                        }
                    },
                )
            }
        }
    }
}

/// 出す項目を 1 つ切り替える。並びは画面に出す順にそろえる。
fn toggle_summary(list: &mut Vec<String>, key: &str) {
    if let Some(at) = list.iter().position(|k| k == key) {
        list.remove(at);
    } else {
        list.push(key.to_owned());
    }
    list.sort_by_key(|k| {
        board::SUMMARY_ITEMS
            .iter()
            .position(|(known, _)| known == k)
    });
}

/// 段階 1 つ：名前、あたる状態、並べ替えと削除。
#[component]
fn stage_card(stages: RwSignal<Option<Vec<BoardStage>>>, stage: BoardStage) -> Element {
    let id = stage.id.clone();
    let label = signal(stage.label.clone());
    let for_label = id.clone();
    effect(move || {
        let label = label.get();
        edit_stage(stages, &for_label, |stage| stage.label = label);
    });
    let for_status = id.clone();
    let status = computed(move || {
        stages.with(|list| {
            list.iter()
                .flatten()
                .find(|stage| stage.id == for_status)
                .map(|stage| stage.status.clone())
                .unwrap_or_default()
        })
    });
    let for_number = id.clone();
    let number = computed(move || {
        stages.with(|list| {
            list.iter()
                .flatten()
                .position(|stage| stage.id == for_number)
                .map_or_else(String::new, |at| format!("{}", at + 1))
        })
    });
    let (up, down, remove) = (id.clone(), id.clone(), id.clone());
    render! {
        View(style: group_style()) {
            View(style: row_style().border_bottom(hairline())) {
                Text(
                    value: computed(move || number.get()),
                    style: css!(color: hex(SECONDARY_LABEL), font_size: px(15), width: px(24), flex_shrink: 0.0),
                )
                Input(
                    text: label,
                    placeholder: "段階の名前（例：調理中）",
                    max_length: 20_u32,
                    return_key: ReturnKey::Done,
                    style: field_style().flex_grow(1.0).flex_basis(px(0)),
                )
            }
            ScrollView(
                axis: ScrollAxis::Horizontal,
                style: css!(height: px(52), flex_shrink: 0.0).border_bottom(hairline()),
            ) {
                View(
                    style: css!(
                        display: Display::Flex,
                        flex_direction: FlexDirection::Row,
                        align_items: AlignItems::Center,
                        gap: px(8),
                        padding: (px(10), px(16)),
                    ),
                ) {
                    ForEach(
                        each: move || STATUSES.to_vec(),
                        key: |entry: &(&'static str, &'static str)| entry.0,
                        children: move |entry: ReadSignal<(&'static str, &'static str)>| {
                            let (value, name) = entry.get_untracked();
                            let id = id.clone();
                            render! {
                                View(
                                    style: computed(move || chip_style(status.get() == value)),
                                    on_tap: move |_| edit_stage(stages, &id, |stage| stage.status = value.to_owned()),
                                ) {
                                    Text(value: name, style: computed(move || chip_text_style(status.get() == value)))
                                }
                            }
                        },
                    )
                }
            }
            View(style: row_style().gap(px(8)).padding((px(10), px(16), px(10), px(0)))) {
                View(style: chip_style(false), on_tap: move |_| move_stage(stages, &up, -1)) {
                    Text(value: "↑ 上へ", style: chip_text_style(false))
                }
                View(style: chip_style(false), on_tap: move |_| move_stage(stages, &down, 1)) {
                    Text(value: "↓ 下へ", style: chip_text_style(false))
                }
                View(style: css!(flex_grow: 1.0))
                View(
                    style: chip_style(false),
                    on_tap: move |_| stages.update(|list| {
                        if let Some(list) = list
                            && list.len() > 2
                        {
                            list.retain(|stage| stage.id != remove);
                        }
                    }),
                ) {
                    Text(value: "削除", style: css!(color: hex(RED), font_size: px(15)))
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn summary_items_are_turned_on_and_off_in_board_order() {
        let mut list = vec!["sales".to_owned()];
        super::toggle_summary(&mut list, "orders");
        assert_eq!(list, ["orders", "sales"]);
        super::toggle_summary(&mut list, "sales");
        assert_eq!(list, ["orders"]);
    }

    use super::*;

    #[test]
    fn a_new_stage_goes_before_the_hand_over() {
        let mut list = board::default_board_stages();
        add_stage(&mut list);
        assert_eq!(list.len(), 6);
        assert_eq!(list[4].status, "ready");
        assert_eq!(list[4].label, "");
        assert_eq!(list[5].status, "picked_up");
        assert!(list.iter().filter(|s| s.id == list[4].id).count() == 1);
    }
}
