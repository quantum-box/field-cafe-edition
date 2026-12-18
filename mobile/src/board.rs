//! 注文ボードの段階。名前と並びは会社ごとに Field で決める（注文ボード・注文履歴・
//! 段階を決める画面で使う）。

use serde_json::Value;

/// 注文ボードの段階。名前と並びは店ごとに Field で決め、それぞれが注文の状態の
/// どれかにあたる（同じ状態の段階を並べたり、使わない状態を飛ばしたりできる）。
#[derive(Clone, Debug, PartialEq)]
pub struct BoardStage {
    pub id: String,
    pub label: String,
    pub status: String,
}

/// 状態の進む順。注文ボードに出ない状態は None。
pub fn status_rank(status: &str) -> Option<u8> {
    match status {
        "placed" => Some(0),
        "confirmed" => Some(1),
        "preparing" => Some(2),
        "ready" => Some(3),
        "picked_up" => Some(4),
        _ => None,
    }
}

/// これまでの注文ボードと同じ段階。段階を読めないうちはこれを使う。
pub fn default_board_stages() -> Vec<BoardStage> {
    [
        ("placed", "受付済み", "placed"),
        ("confirmed", "確認済み", "confirmed"),
        ("preparing", "準備中", "preparing"),
        ("ready", "できあがり", "ready"),
        ("picked_up", "お渡し済み", "picked_up"),
    ]
    .into_iter()
    .map(|(id, label, status)| BoardStage {
        id: id.to_owned(),
        label: label.to_owned(),
        status: status.to_owned(),
    })
    .collect()
}

/// GET /v1/order-board の応答から段階を読む。形が崩れていれば決まりの段階。
pub fn board_stages(settings: &Value) -> Vec<BoardStage> {
    let stages: Option<Vec<BoardStage>> = settings["stages"].as_array().map(|list| {
        list.iter()
            .filter_map(|stage| {
                let status = stage["status"].as_str()?;
                status_rank(status)?;
                Some(BoardStage {
                    id: stage["id"].as_str()?.to_owned(),
                    label: stage["label"].as_str()?.to_owned(),
                    status: status.to_owned(),
                })
            })
            .collect()
    });
    match stages {
        Some(stages) if stages.len() >= 2 => stages,
        _ => default_board_stages(),
    }
}

/// 注文が今いる段階の位置（Field の `current_index` と同じ決め方）。記録した段階が
/// 今の状態にあたればそれ、そうでなければ今の状態にあたる最初の段階、それも無ければ
/// その手前の最後の段階。注文ボードに出ない状態なら None。
pub fn board_index(stages: &[BoardStage], order: &Value) -> Option<usize> {
    let status = order["status"].as_str()?;
    let rank = status_rank(status)?;
    let recorded = order["boardStageId"].as_str();
    if let Some(index) =
        recorded.and_then(|id| stages.iter().position(|s| s.id == id && s.status == status))
    {
        return Some(index);
    }
    if let Some(index) = stages.iter().position(|s| s.status == status) {
        return Some(index);
    }
    Some(
        stages
            .iter()
            .rposition(|s| status_rank(&s.status).is_some_and(|r| r < rank))
            .unwrap_or(0),
    )
}

/// 今の段階と次の段階。最後の段階にいれば次は None。
pub fn board_step<'a>(
    stages: &'a [BoardStage],
    order: &Value,
) -> Option<(&'a BoardStage, Option<&'a BoardStage>)> {
    let index = board_index(stages, order)?;
    Some((&stages[index], stages.get(index + 1)))
}

/// 段階を読み書きするパス（GET・PUT /v1/order-board）。読んだ中身はこのパスで覚えておく。
pub const BOARD_PATH: &str = "/v1/order-board";

/// 段階が選べる注文の状態と、その呼び方（進む順）。
pub const STATUSES: [(&str, &str); 5] = [
    ("placed", "受付済み"),
    ("confirmed", "確認済み"),
    ("preparing", "準備中"),
    ("ready", "できあがり"),
    ("picked_up", "お渡し済み"),
];

/// 前に読んだ会社の段階。まだ読んでいなければ決まりの段階。
pub fn cached_stages(tenant: &crate::api::Tenant) -> Vec<BoardStage> {
    crate::cache::get(tenant, BOARD_PATH)
        .map_or_else(default_board_stages, |settings| board_stages(&settings))
}

/// 注文の今の段階の名前。段階にあたらない状態（取り消しなど）は状態の呼び方。
pub fn order_stage_label(stages: &[BoardStage], order: &Value) -> String {
    board_step(stages, order).map_or_else(
        || crate::features::status_label(order["status"].as_str().unwrap_or_default()),
        |(current, _)| current.label.clone(),
    )
}

/// 注文に今の段階の名前（`stageLabel`）を入れる。注文履歴の一覧と詳細はこれを状態として出す。
pub fn with_stage_label(stages: &[BoardStage], mut order: Value) -> Value {
    if order.is_object() && order.get("orderId").is_some() {
        order["stageLabel"] = Value::String(order_stage_label(stages, &order));
    }
    order
}

/// 保存できない並びの理由。保存できれば None。Field の検査と同じ決まり。
pub fn stages_problem(stages: &[BoardStage]) -> Option<&'static str> {
    if stages.len() < 2 || stages.len() > 10 {
        return Some("段階は 2〜10 個にしてください。");
    }
    if stages[0].status != "placed" {
        return Some("最初の段階は「受付済み」にあたるものにしてください。");
    }
    if stages[stages.len() - 1].status != "picked_up" {
        return Some("最後の段階は「お渡し済み」にあたるものにしてください。");
    }
    if stages.iter().filter(|s| s.status == "picked_up").count() != 1 {
        return Some("「お渡し済み」にあたる段階は最後の 1 つだけにしてください。");
    }
    for (index, stage) in stages.iter().enumerate() {
        let count = stage.label.trim().chars().count();
        if count == 0 || count > 20 {
            return Some("段階の名前は 1〜20 文字で入れてください。");
        }
        if index > 0 && status_rank(&stage.status) < status_rank(&stages[index - 1].status) {
            return Some("段階は、注文の状態が前に戻らない順に並べてください。");
        }
    }
    None
}

/// 新しい段階の ID。会社の中で重ならない英小文字と数字（desktop の newStageId と同じ）。
pub fn new_stage_id(stages: &[BoardStage]) -> String {
    (1..)
        .map(|n| format!("stage-{n}"))
        .find(|id| stages.iter().all(|s| &s.id != id))
        .unwrap_or_default()
}

/// iPad の左の一覧の下「今日」に出せる項目（Field の鍵と、画面の名前）。並びは出す順。
pub const SUMMARY_ITEMS: [(&str, &str); 4] = [
    ("orders", "注文数"),
    ("guests", "客数"),
    ("sales", "金額"),
    ("methods", "払い方ごとの金額"),
];

/// 会社が「今日」に出すと決めた項目。決めていない会社と、まだ項目を返さない Field は全部。
pub fn summary_items(settings: &Value) -> Vec<String> {
    match settings["summaryItems"].as_array() {
        Some(items) => items
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect(),
        None => SUMMARY_ITEMS
            .iter()
            .map(|(key, _)| (*key).to_owned())
            .collect(),
    }
}

/// 保存の本文。品目のまとめは送らない（Field にあるまとめがそのまま残る）。
pub fn save_body(stages: &[BoardStage], revision: i64, summary: &[String]) -> Value {
    serde_json::json!({
        "stages": stages
            .iter()
            .map(|s| serde_json::json!({ "id": s.id, "label": s.label.trim(), "status": s.status }))
            .collect::<Vec<_>>(),
        "summaryItems": summary,
        "expectedRevision": revision,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn stage(id: &str, label: &str, status: &str) -> BoardStage {
        BoardStage {
            id: id.into(),
            label: label.into(),
            status: status.into(),
        }
    }

    #[test]
    fn the_default_stages_can_be_saved() {
        assert_eq!(stages_problem(&default_board_stages()), None);
    }

    #[test]
    fn stages_follow_the_field_rules() {
        let first = stage("a", "受付", "placed");
        let last = stage("z", "お渡し", "picked_up");
        assert!(stages_problem(std::slice::from_ref(&first)).is_some());
        assert!(stages_problem(&[stage("a", "調理", "preparing"), last.clone()]).is_some());
        assert!(
            stages_problem(&[first.clone(), stage("b", "", "preparing"), last.clone()]).is_some()
        );
        assert!(
            stages_problem(&[
                first.clone(),
                stage("b", "できた", "ready"),
                stage("c", "調理", "preparing"),
                last.clone()
            ])
            .is_some()
        );
        assert_eq!(
            stages_problem(&[
                first,
                stage("b", "調理中", "preparing"),
                stage("c", "盛り付け", "preparing"),
                last
            ]),
            None
        );
    }

    #[test]
    fn new_ids_do_not_collide() {
        let stages = [
            stage("stage-1", "a", "placed"),
            stage("stage-2", "b", "picked_up"),
        ];
        assert_eq!(new_stage_id(&stages), "stage-3");
    }

    #[test]
    fn the_order_history_shows_the_company_stage_name() {
        let stages = board_stages(&json!({ "stages": [
            { "id": "in", "label": "受付", "status": "placed" },
            { "id": "cooking", "label": "調理中", "status": "preparing" },
            { "id": "out", "label": "お渡し", "status": "picked_up" },
        ]}));
        assert_eq!(
            order_stage_label(&stages, &json!({ "status": "preparing" })),
            "調理中"
        );
        // 使わない状態（確認済み）は、その手前の段階に出す。
        assert_eq!(
            order_stage_label(&stages, &json!({ "status": "confirmed" })),
            "受付"
        );
        assert_eq!(
            order_stage_label(&stages, &json!({ "status": "cancelled" })),
            "キャンセル"
        );
    }

    #[test]
    fn saving_leaves_the_item_groups_alone() {
        let body = save_body(
            &[
                stage("a", " 受付 ", "placed"),
                stage("b", "お渡し", "picked_up"),
            ],
            3,
            &["sales".to_owned()],
        );
        assert_eq!(body["expectedRevision"], 3);
        assert_eq!(body["stages"][0]["label"], "受付");
        assert_eq!(body["summaryItems"], json!(["sales"]));
        assert!(body.get("groups").is_none());
    }

    #[test]
    fn every_summary_item_is_shown_until_the_company_chooses() {
        assert_eq!(
            summary_items(&json!({ "stages": [] })),
            ["orders", "guests", "sales", "methods"]
        );
        assert_eq!(
            summary_items(&json!({ "summaryItems": ["guests"] })),
            ["guests"]
        );
        assert!(summary_items(&json!({ "summaryItems": [] })).is_empty());
    }
}
