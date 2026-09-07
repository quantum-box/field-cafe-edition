//! Address input assistance through Field's authenticated ERP API.
use axum::{
    extract::{Query, State},
    http::HeaderMap,
    Json,
};
use serde::Deserialize;

use crate::{
    field::PostalAddressList,
    gateway::{resolve_credentials, ApiError},
    AppState,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostalQuery {
    postal_code: String,
}

pub async fn search(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<PostalQuery>,
) -> Result<Json<PostalAddressList>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    Ok(Json(
        state
            .field
            .postal_code_addresses(credentials.as_field(), &query.postal_code)
            .await?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::field::{FieldClient, FieldCredentials};
    use axum::{routing::get, Router};
    use serde_json::json;

    #[tokio::test]
    async fn forwards_postal_query_and_caller_context_to_field() {
        let router = Router::new().route("/v1/erp/postal-code-addresses", get(|headers: HeaderMap, Query(query): Query<PostalQuery>| async move {
            assert_eq!(query.postal_code, "100-0001");
            assert_eq!(headers["authorization"], "Bearer postal-test");
            assert_eq!(headers["x-operator-id"], "tn_test");
            assert_eq!(headers["x-platform-id"], "platform_test");
            Json(json!({"items": [{"postalCode": "1000001", "state": "東京都", "city": "千代田区", "address1": "千代田"}]}))
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let client = FieldClient::new(base_url).unwrap();
        let addresses = client
            .postal_code_addresses(
                FieldCredentials {
                    authorization: "Bearer postal-test",
                    operator_id: "tn_test",
                    platform_id: Some("platform_test"),
                },
                "100-0001",
            )
            .await
            .unwrap();
        assert_eq!(addresses.items.len(), 1);
        assert_eq!(addresses.items[0].city, "千代田区");
        server.abort();
    }

    #[tokio::test]
    async fn propagates_field_permission_denial() {
        let router = Router::new().route(
            "/v1/erp/postal-code-addresses",
            get(|| async {
                (
                    axum::http::StatusCode::FORBIDDEN,
                    Json(json!({"message": "denied"})),
                )
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let client =
            FieldClient::new(format!("http://{}", listener.local_addr().unwrap())).unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let result = client
            .postal_code_addresses(
                FieldCredentials {
                    authorization: "Bearer postal-test",
                    operator_id: "tn_test",
                    platform_id: None,
                },
                "1000001",
            )
            .await;
        assert!(matches!(
            result,
            Err(crate::field::FieldError::Forbidden(_))
        ));
        server.abort();
    }
}
