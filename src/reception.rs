//! Dog run self-service reception.
//!
//! The first vertical slice of this app, kept as it was: reception records are
//! process-local and no customer data leaves the machine.

use std::sync::atomic::{AtomicU64, Ordering};

use axum::{
    extract::{rejection::JsonRejection, Json},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};

const ONE_DOG_AMOUNT: u32 = 1_600;
const TWO_DOG_AMOUNT: u32 = 2_600;
const REQUIRED_RULE_COUNT: usize = 4;

/// Reception records are intentionally process-local for this first vertical
/// slice. There is no database or file persistence behind this counter.
static NEXT_RECEPTION_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceptionRequest {
    pub owner: Owner,
    pub dogs: Vec<Dog>,
    pub confirmed_rules: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Owner {
    pub name: String,
    pub name_kana: String,
    pub phone: String,
    pub email: Option<String>,
    pub address: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Dog {
    pub name: String,
    pub breed: String,
    pub age_years: u8,
    pub sex: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceptionResponse {
    pub reception_id: u64,
    pub status: &'static str,
    pub dog_count: usize,
    pub total_amount: u32,
}

#[derive(Debug, Serialize)]
struct ErrorResponse {
    error: &'static str,
    message: String,
}

pub async fn create_reception(payload: Result<Json<ReceptionRequest>, JsonRejection>) -> Response {
    let request = match payload {
        Ok(Json(request)) => request,
        Err(rejection) => {
            return invalid_reception(format!("invalid JSON request: {rejection}"));
        }
    };

    if let Err(message) = validate_reception(&request) {
        return invalid_reception(message);
    }

    let dog_count = request.dogs.len();
    let total_amount = match dog_count {
        1 => ONE_DOG_AMOUNT,
        2 => TWO_DOG_AMOUNT,
        _ => unreachable!("validate_reception accepts only one or two dogs"),
    };
    let reception_id = NEXT_RECEPTION_ID.fetch_add(1, Ordering::Relaxed);

    (
        StatusCode::CREATED,
        Json(ReceptionResponse {
            reception_id,
            status: "accepted",
            dog_count,
            total_amount,
        }),
    )
        .into_response()
}

fn validate_reception(request: &ReceptionRequest) -> Result<(), String> {
    match request.dogs.len() {
        1 | 2 => {}
        count => {
            return Err(format!(
                "dogs must contain 1 or 2 entries (received {count})"
            ))
        }
    }

    if request.owner.name.trim().is_empty() {
        return Err("owner.name must not be empty".to_owned());
    }
    if request.owner.phone.trim().is_empty() {
        return Err("owner.phone must not be empty".to_owned());
    }
    if request.confirmed_rules.len() < REQUIRED_RULE_COUNT {
        return Err(format!(
            "confirmedRules must contain at least {REQUIRED_RULE_COUNT} entries"
        ));
    }

    Ok(())
}

fn invalid_reception(message: impl Into<String>) -> Response {
    (
        StatusCode::BAD_REQUEST,
        Json(ErrorResponse {
            error: "invalid_reception",
            message: message.into(),
        }),
    )
        .into_response()
}
