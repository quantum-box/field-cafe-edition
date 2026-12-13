//! メニュー検索のゆるい照合（desktop の `searchText.ts` と同じ考え方）。
//!
//! スタッフは急いで打つので表記がそろわない：「こーひー」「ｺｰﾋｰ」「ＣＡＦＥ」
//! 「カフエ」「ぐあば」。検索語と商品名の両方を同じ形に畳んでから比べる。
//!
//! - 全角英数字 → 半角、大文字 → 小文字
//! - カタカナ・半角カタカナ → ひらがな
//! - 小さいかな → 普通のかな（ぁ→あ、ゃ→や、っ→つ）
//! - 濁点・半濁点を落とす（が→か、ぱ→は）
//! - 空白・長音・中黒・ハイフンを落とす
//!
//! 漢字は、カフェのメニューに出る言葉の読み表（desktop と同じ
//! `desktop/src/kanjiReadings.json`）で読みにしても比べる。「ま」で「抹茶ラテ」、
//! 「ほうじ」で「焙じ茶」が出る。表にない漢字は書いたとおりに比べる。

use std::sync::LazyLock;

/// 漢字の言葉と読み。長い言葉から先に当てる（「黒胡麻」を「黒」より先に）。
static READINGS: LazyLock<Vec<(String, String)>> = LazyLock::new(|| {
    let table: std::collections::HashMap<String, String> =
        serde_json::from_str(include_str!("../../desktop/src/kanjiReadings.json"))
            .expect("kanjiReadings.json は 言葉→読み の JSON");
    let mut words: Vec<_> = table.into_iter().collect();
    words.sort_by_key(|(word, _)| std::cmp::Reverse(word.chars().count()));
    words
});

/// 表にある漢字の言葉を、ひらがなの読みに置き換えた `text`。
pub fn kanji_to_reading(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    'outer: while let Some(c) = rest.chars().next() {
        for (word, reading) in READINGS.iter() {
            if let Some(after) = rest.strip_prefix(word.as_str()) {
                out.push_str(reading);
                rest = after;
                continue 'outer;
            }
        }
        out.push(c);
        rest = &rest[c.len_utf8()..];
    }
    out
}

/// 半角カタカナ ｱ〜ﾝ（U+FF71〜U+FF9D）に対応するひらがな。
const HALF_WIDTH_KANA: &str =
    "あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほまみむめもやゆよらりるれろわん";
/// 半角の小さいカタカナ ｧ〜ｯ（U+FF67〜U+FF6F）に対応するひらがな（大きい形）。
const HALF_WIDTH_SMALL_KANA: &str = "あいうえおやゆよつ";

fn shifted(c: char, by: u32) -> char {
    char::from_u32(c as u32 - by).unwrap_or(c)
}

fn fold_char(c: char) -> Option<char> {
    // 幅とカタカナをそろえる。
    let c = match c {
        '！'..='～' => shifted(c, 0xFEE0),
        'ァ'..='ヶ' => shifted(c, 0x60),
        'ｦ' => 'を',
        'ｧ'..='ｯ' => HALF_WIDTH_SMALL_KANA
            .chars()
            .nth((c as u32 - 0xFF67) as usize)?,
        'ｱ'..='ﾝ' => HALF_WIDTH_KANA.chars().nth((c as u32 - 0xFF71) as usize)?,
        other => other,
    };
    // 小さいかなを大きくし、濁点・半濁点を落とす。
    let c = match c {
        'ぁ' | 'ぃ' | 'ぅ' | 'ぇ' | 'ぉ' | 'っ' | 'ゃ' | 'ゅ' | 'ょ' | 'ゎ' => {
            char::from_u32(c as u32 + 1).unwrap_or(c)
        }
        'ゕ' => 'か',
        'ゖ' => 'け',
        'ゔ' => 'う',
        'が'..='ぢ' if c as u32 % 2 == 0 => shifted(c, 1),
        'づ'..='ど' if c as u32 % 2 == 1 => shifted(c, 1),
        'ば'..='ぽ' => shifted(c, (c as u32 - 0x306F) % 3),
        other => other,
    };
    match c {
        // 長音・ハイフン・中黒・濁点記号（結合文字と単独、半角）は比べない。
        'ー' | 'ｰ' | '-' | '‐' | '・' | '･' | '\u{3099}' | '\u{309A}' | '゛' | '゜' | 'ﾞ' | 'ﾟ' => {
            None
        }
        c if c.is_whitespace() => None,
        c => Some(c),
    }
}

/// 比べる前の形に畳む。
pub fn fold(text: &str) -> String {
    text.chars()
        .flat_map(char::to_lowercase)
        .filter_map(fold_char)
        .collect()
}

/// 畳んだ `text` が、畳んだ検索語を含むか。空の検索語は何にでも当たる。
pub fn matches(query: &str, text: &str) -> bool {
    let needle = fold(query);
    if needle.is_empty() || fold(text).contains(&needle) {
        return true;
    }
    let reading = kanji_to_reading(text);
    reading != text && fold(&reading).contains(&needle)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folds_width_case_and_kana_into_one_form() {
        assert_eq!(fold("ＣＡＦＥ Latte"), "cafelatte");
        assert_eq!(fold("コーヒー"), "こひ");
        assert_eq!(fold("ｺｰﾋｰ"), "こひ");
        assert_eq!(fold("こーひー"), "こひ");
        assert_eq!(fold("カフェ"), fold("カフエ"));
        assert_eq!(fold("グァバ"), fold("ぐあば"));
        assert_eq!(fold("ｸﾞｧﾊﾞ"), fold("グァバ"));
        assert_eq!(fold("パンケーキ"), "はんけき");
        assert_eq!(fold("ホット・ドッグ"), "ほつととつく");
    }

    #[test]
    fn matches_loosely_typed_queries() {
        assert!(matches("こーひー", "アイスコーヒー"));
        assert!(matches("latte", "カフェ Ｌａｔｔｅ"));
        assert!(matches("  ", "なんでも"));
        assert!(matches("抹茶", "抹茶ラテ"));
        assert!(!matches("紅茶", "アイスコーヒー"));
    }

    #[test]
    fn kanji_menu_names_are_found_by_their_reading() {
        assert!(matches("ま", "抹茶ラテ"));
        assert!(matches("まっちゃ", "抹茶ラテ"));
        assert!(matches("マッチャ", "抹茶ラテ"));
        assert!(matches("ほうじ", "焙じ茶ラテ"));
        assert!(matches("くろごま", "黒胡麻プリン"));
        assert!(matches("こーひー", "水出し珈琲"));
        assert!(!matches("ま", "カフェラテ"));
        assert_eq!(kanji_to_reading("黒胡麻と苺"), "くろごまといちご");
    }
}
