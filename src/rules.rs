//! ご利用前の確認事項。ID と文言の定義元であり、UI は
//! `GET /v1/reception-form` を通してこの値を読み込む。

use std::collections::HashSet;

use serde::Serialize;

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Rule {
    pub id: &'static str,
    pub title: &'static str,
    pub detail: &'static str,
}

pub const RULES: [Rule; 4] = [
    Rule {
        id: "vaccination",
        title: "混合ワクチンを確認しました",
        detail: "接種証明書が有効期間内であること",
    },
    Rule {
        id: "health",
        title: "本日の体調に問題はありません",
        detail: "皮膚病・伝染性疾患などの異常がないこと",
    },
    Rule {
        id: "supervision",
        title: "愛犬から目を離しません",
        detail: "トラブル時は当事者同士で対応すること",
    },
    Rule {
        id: "manners",
        title: "施設内のマナーに同意します",
        detail: "無駄吠え防止・持ち込みルールを守ること",
    },
];

/// 送信された確認済み ID を検証し、定義順に正規化した ID を返す。
///
/// 件数ではなく ID の集合として検査するため、同じ ID を繰り返しても、
/// 未知の ID を混ぜても受付は成立しない。
pub fn validate(confirmed: &[String]) -> Result<Vec<&'static str>, String> {
    let confirmed: HashSet<&str> = confirmed.iter().map(|id| id.trim()).collect();

    if confirmed
        .iter()
        .any(|id| !RULES.iter().any(|rule| rule.id == *id))
    {
        return Err(
            "ご利用前の確認事項の内容が正しくありません。最初の画面からやり直してください。"
                .to_owned(),
        );
    }

    if RULES.iter().any(|rule| !confirmed.contains(rule.id)) {
        return Err("ご利用前の確認事項をすべてご確認ください。".to_owned());
    }

    Ok(RULES.iter().map(|rule| rule.id).collect())
}

/// 店舗が Field に確認事項を登録していると、スタッフ画面はそちらだけを出す。
/// そのときは固定の確認事項が空で届くので、空だけは通す。空でよい店舗かどうかは
/// Field の確認事項を読める登録時に確かめる。
pub fn validate_unless_replaced(confirmed: &[String]) -> Result<Vec<&'static str>, String> {
    if confirmed.is_empty() {
        return Ok(Vec::new());
    }
    validate(confirmed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_empty_answer_is_left_to_the_store_check_but_a_partial_one_is_refused() {
        assert!(validate_unless_replaced(&[]).unwrap().is_empty());
        assert!(validate_unless_replaced(&ids(&["vaccination"])).is_err());
    }

    fn ids(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| (*value).to_owned()).collect()
    }

    #[test]
    fn accepts_every_rule_regardless_of_order() {
        let confirmed = ids(&["manners", "health", "vaccination", "supervision"]);
        assert_eq!(
            validate(&confirmed).unwrap(),
            vec!["vaccination", "health", "supervision", "manners"]
        );
    }

    #[test]
    fn rejects_a_missing_rule() {
        let confirmed = ids(&["vaccination", "health", "supervision"]);
        assert_eq!(
            validate(&confirmed).unwrap_err(),
            "ご利用前の確認事項をすべてご確認ください。"
        );
    }

    #[test]
    fn rejects_the_same_rule_repeated_to_reach_the_count() {
        let confirmed = ids(&["vaccination", "vaccination", "vaccination", "vaccination"]);
        assert_eq!(
            validate(&confirmed).unwrap_err(),
            "ご利用前の確認事項をすべてご確認ください。"
        );
    }

    #[test]
    fn rejects_unknown_rule_ids() {
        let confirmed = ids(&["x", "x", "x", "x"]);
        assert!(validate(&confirmed)
            .unwrap_err()
            .contains("確認事項の内容が正しくありません"));
    }
}
