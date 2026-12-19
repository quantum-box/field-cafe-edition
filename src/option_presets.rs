//! 選択肢セット（`/v1/menu/option-presets`）。
//!
//! 「コーヒーはどれもサイズとショット追加」のように、何品にも同じ選択肢を付けるとき、
//! セットを 1 つ作ってメニューに当てる。セットの置き場は Field
//! （`/v1/order/option-presets`）で、ここは画面の言葉をそのまま渡す口だけを持つ。
//! セットを直すと、当てているメニューの選択肢は Field が書き直し、注文画面にも出し直す。
//!
//! メニューに当てるのは、メニューの保存（`optionGroups[].presetId`）で行う。

use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use reqwest::Method;
use serde_json::Value;

use crate::gateway::{resolve_credentials, ApiError, AppState};

const PRESETS_PATH: &str = "/v1/order/option-presets";

/// 画面で断れる入力を、Field に送る前に断る。中身の細かい決まりは Field が見る。
fn validate(body: &Value) -> Result<(), ApiError> {
    if body["name"]
        .as_str()
        .is_none_or(|name| name.trim().is_empty())
    {
        return Err(ApiError::bad_request("セットの名前を入力してください"));
    }
    if body["optionGroups"]
        .as_array()
        .is_none_or(|groups| groups.is_empty())
    {
        return Err(ApiError::bad_request(
            "選択肢のまとまりを 1 つ以上入れてください",
        ));
    }
    Ok(())
}

/// Field の id（`opp_…`）だけを道に入れる。ほかの文字で別の道を指させない。
fn preset_path(preset_id: &str) -> Result<String, ApiError> {
    let valid = !preset_id.is_empty()
        && preset_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    if !valid {
        return Err(ApiError::bad_request("セットの指定が正しくありません"));
    }
    Ok(format!("{PRESETS_PATH}/{preset_id}"))
}

/// セットの一覧（それぞれ、当てているメニューの数つき）。
pub async fn list_option_presets(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    let list: Value = state
        .field
        .request(Method::GET, PRESETS_PATH, credentials.as_field(), None)
        .await?;
    Ok(Json(list))
}

pub async fn create_option_preset(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    validate(&body)?;
    let created: Value = state
        .field
        .request(
            Method::POST,
            PRESETS_PATH,
            credentials.as_field(),
            Some(body),
        )
        .await?;
    Ok((StatusCode::CREATED, Json(created)))
}

/// セットを直す。当てているメニューの選択肢も、Field がこの中身に書き直す。
pub async fn update_option_preset(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(preset_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    validate(&body)?;
    let path = preset_path(&preset_id)?;
    let updated: Value = state
        .field
        .request(Method::PATCH, &path, credentials.as_field(), Some(body))
        .await?;
    Ok(Json(updated))
}

/// セットを消す。当てていたメニューの選択肢は、そのメニューだけのものとして残る。
pub async fn delete_option_preset(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(preset_id): Path<String>,
) -> Result<StatusCode, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    let path = preset_path(&preset_id)?;
    let _: Value = state
        .field
        .request(Method::DELETE, &path, credentials.as_field(), None)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_preset_needs_a_name_and_a_group() {
        assert!(validate(&json!({"name": " ", "optionGroups": [{}]})).is_err());
        assert!(validate(&json!({"name": "コーヒー", "optionGroups": []})).is_err());
        assert!(validate(&json!({"name": "コーヒー"})).is_err());
        assert!(
            validate(&json!({"name": "コーヒー", "optionGroups": [{"name": "サイズ"}]})).is_ok()
        );
    }

    #[test]
    fn only_a_plain_id_reaches_the_field_path() {
        assert_eq!(
            preset_path("opp_01abc").unwrap(),
            "/v1/order/option-presets/opp_01abc"
        );
        assert!(preset_path("../products").is_err());
        assert!(preset_path("opp_1?x=1").is_err());
        assert!(preset_path("").is_err());
    }
}
