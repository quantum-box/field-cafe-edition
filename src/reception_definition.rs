//! Field-owned reception definitions and answer validation.
use std::collections::BTreeMap;

use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{
    field::{Customer, FieldClient, FieldCredentials, MembershipSubject},
    gateway::ApiError,
    receptions::ValidReception,
    AppState,
};

pub type Values = BTreeMap<String, Value>;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceptionField {
    pub field_key: String,
    pub enabled: bool,
    /// 店頭スタッフが入力するときの必須（Field の「必須」）。Field の登録が
    /// 受け付ける条件そのものなので、ここでもこの値で確かめる。
    pub required: bool,
    /// お客さま自身が入力するときの必須（Field の「お客様入力で必須」）。
    /// 店頭の受付端末でお客さまが入力するときだけ画面が足して使う。スタッフの
    /// 入力には当てない。古い Field は返さないので、無いときは必須にしない。
    #[serde(default)]
    pub required_for_self_entry: bool,
    pub label: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomField {
    pub field_key: String,
    pub entity_type: String,
    pub field_type: String,
    pub label: String,
    pub required: bool,
    pub active: bool,
    pub options: Option<Vec<String>>,
    pub placeholder: Option<String>,
    pub sort_order: i32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceptionDefinition {
    pub reception_fields: Vec<ReceptionField>,
    pub custom_field_definitions: Vec<CustomField>,
    pub membership_plans: Vec<crate::field::MembershipPlan>,
}

#[derive(Deserialize)]
struct Items<T> {
    items: Vec<T>,
}

pub async fn load(
    field: &FieldClient,
    credentials: FieldCredentials<'_>,
) -> Result<ReceptionDefinition, ApiError> {
    let (fields, customer, subject) = tokio::try_join!(
        field.request::<Items<ReceptionField>>(
            Method::GET,
            "/v1/erp/membership/reception-fields",
            credentials,
            None
        ),
        field.request::<Items<CustomField>>(
            Method::GET,
            "/v1/erp/custom-fields/definitions?entityType=consumer",
            credentials,
            None
        ),
        field.request::<Items<CustomField>>(
            Method::GET,
            "/v1/erp/custom-fields/definitions?entityType=customer_subject",
            credentials,
            None
        ),
    )?;
    let mut custom_field_definitions: Vec<_> = customer
        .items
        .into_iter()
        .chain(subject.items)
        .filter(|field| {
            field.active && matches!(field.entity_type.as_str(), "consumer" | "customer_subject")
        })
        .collect();
    custom_field_definitions
        .sort_by(|a, b| (a.sort_order, &a.field_key).cmp(&(b.sort_order, &b.field_key)));
    let plans_enabled = fields
        .items
        .iter()
        .any(|field| field.enabled && field.field_key == "plan");
    let membership_plans = if plans_enabled {
        field.membership_plans(credentials).await?
    } else {
        Vec::new()
    };
    Ok(ReceptionDefinition {
        reception_fields: fields.items,
        custom_field_definitions,
        membership_plans,
    })
}

impl ReceptionDefinition {
    pub fn check_supported(&self) -> Result<(), String> {
        if !self
            .reception_fields
            .iter()
            .any(|f| f.field_key == "subject_name" && f.enabled)
        {
            return Err("Fieldの受付項目で愛犬の対象欄を有効にしてください。ドッグラン受付には愛犬名が必要です。".into());
        }
        for f in &self.custom_field_definitions {
            if !matches!(
                f.field_type.as_str(),
                "text" | "email" | "tel" | "number" | "date" | "select" | "boolean"
            ) {
                return Err(format!(
                    "「{}」の入力形式に対応していません。スタッフへお知らせください。",
                    f.label
                ));
            }
        }
        Ok(())
    }

    pub fn validate(&self, reception: &ValidReception) -> Result<(), String> {
        self.check_supported()?;
        let o = &reception.owner;
        for f in self.reception_fields.iter().filter(|f| !f.enabled) {
            let supplied = match f.field_key.as_str() {
                "customer_name_kana" => !o.name_kana.is_empty(),
                "customer_phone" => !o.phone.is_empty(),
                "customer_email" => o.email.is_some(),
                "customer_address" => o.address.is_some(),
                "customer_birth_date" => o.birth_date.is_some(),
                "customer_sex" => o.sex.is_some(),
                "subject_birth_date" => reception.dogs.iter().any(|d| d.birth_date.is_some()),
                "subject_sex" => reception.dogs.iter().any(|d| !d.sex.is_empty()),
                "subject_note" => reception.dogs.iter().any(|d| d.note.is_some()),
                _ => false,
            };
            if supplied {
                return Err(format!(
                    "{}は現在の受付では使用できません。フォームを読み直してください。",
                    f.label
                ));
            }
        }

        for f in self
            .reception_fields
            .iter()
            .filter(|f| f.enabled && f.required)
        {
            let present = match f.field_key.as_str() {
                "customer_name_kana" => !o.name_kana.is_empty(),
                "customer_phone" => !o.phone.is_empty(),
                "customer_email" => o.email.is_some(),
                "customer_address" => o.address.is_some(),
                "customer_birth_date" => o.birth_date.is_some(),
                "customer_sex" => o.sex.is_some(),
                "subject_birth_date" => reception.dogs.iter().all(|d| d.birth_date.is_some()),
                "subject_sex" => reception.dogs.iter().all(|d| !d.sex.is_empty()),
                "subject_note" => reception.dogs.iter().all(|d| d.note.is_some()),
                _ => true,
            };
            if !present {
                return Err(format!(
                    "{}を入力してください。受付設定が変わった場合はフォームを読み直してください。",
                    f.label
                ));
            }
        }
        validate_custom(&self.custom_field_definitions, "consumer", &o.custom_fields)?;
        for dog in &reception.dogs {
            validate_custom(
                &self.custom_field_definitions,
                "customer_subject",
                &dog.custom_fields,
            )?;
        }
        Ok(())
    }
}

pub fn validate_date(value: Option<&str>) -> Result<(), String> {
    if let Some(value) = value.filter(|v| !v.trim().is_empty()) {
        if value.len() != 10 || chrono::NaiveDate::parse_from_str(value, "%Y-%m-%d").is_err() {
            return Err("日付はYYYY-MM-DD形式で入力してください。".into());
        }
    }
    Ok(())
}

pub fn validate_custom(
    definitions: &[CustomField],
    entity: &str,
    values: &Values,
) -> Result<(), String> {
    for (key, value) in values {
        let f = definitions
            .iter()
            .find(|f| f.active && f.entity_type == entity && f.field_key == *key)
            .ok_or_else(|| {
                "受付項目が変更されています。フォームを読み直してください。".to_owned()
            })?;
        if value.is_null() || value.as_str().is_some_and(|v| v.trim().is_empty()) {
            if f.required {
                return Err(format!("{}を入力してください。", f.label));
            }
            continue;
        }
        let valid = match f.field_type.as_str() {
            "text" | "email" | "tel" => value.as_str().is_some_and(|v| v.chars().count() <= 4000),
            "number" => value.is_number(),
            "boolean" => value.is_boolean(),
            "date" => value
                .as_str()
                .is_some_and(|v| validate_date(Some(v)).is_ok()),
            "select" => value.as_str().is_some_and(|v| {
                f.options
                    .as_ref()
                    .is_some_and(|options| options.iter().any(|option| option == v))
            }),
            _ => false,
        };
        if !valid {
            return Err(format!("{}の入力内容をご確認ください。", f.label));
        }
    }
    for f in definitions
        .iter()
        .filter(|f| f.active && f.entity_type == entity && f.required)
    {
        if values
            .get(&f.field_key)
            .is_none_or(|v| v.is_null() || v.as_str().is_some_and(|v| v.trim().is_empty()))
        {
            return Err(format!("{}を入力してください。", f.label));
        }
    }
    Ok(())
}

pub(crate) async fn read_values(
    field: &FieldClient,
    credentials: FieldCredentials<'_>,
    entity: &str,
    id: &str,
) -> Result<Values, ApiError> {
    let path = format!("/v1/erp/custom-fields/values/{entity}/{id}");
    let stored: Value = field.request(Method::GET, &path, credentials, None).await?;
    serde_json::from_value(stored["values"].clone())
        .map_err(|_| ApiError::bad_request("Fieldの登録済み回答を読み取れませんでした。"))
}

fn existing_answer_body(entity: &str, values: Values, acknowledged: &[String]) -> Value {
    let missing: Vec<_> = acknowledged
        .iter()
        .filter(|key| {
            key.strip_prefix(entity)
                .and_then(|suffix| suffix.strip_prefix('.'))
                .is_some_and(|field_key| !values.contains_key(field_key))
        })
        .collect();
    let mut body = json!({"values": values});
    if !missing.is_empty() {
        body["acknowledgedMissingFields"] = json!(missing);
    }
    body
}

async fn merge_values(
    field: &FieldClient,
    credentials: FieldCredentials<'_>,
    entity: &str,
    id: &str,
    answers: &Values,
    definitions: &[CustomField],
    acknowledged: &[String],
) -> Result<(), ApiError> {
    if answers.is_empty() {
        return Ok(());
    }
    let path = format!("/v1/erp/custom-fields/values/{entity}/{id}");
    let mut values = read_values(field, credentials, entity, id).await?;
    values.retain(|key, _| {
        definitions
            .iter()
            .any(|f| f.active && f.entity_type == entity && f.field_key == *key)
    });
    for (key, value) in answers {
        if !value.is_null() && !value.as_str().is_some_and(|v| v.trim().is_empty()) {
            values.insert(key.clone(), value.clone());
        }
    }
    let body = existing_answer_body(entity, values, acknowledged);
    let _: Value = field
        .request(Method::PUT, &path, credentials, Some(body))
        .await?;
    Ok(())
}

pub async fn save_existing_answers(
    state: &AppState,
    credentials: FieldCredentials<'_>,
    reception: &ValidReception,
    customer: Option<&Customer>,
    subjects: &[MembershipSubject],
    definitions: &[CustomField],
) -> Result<(), ApiError> {
    if let Some(customer) = customer {
        merge_values(
            &state.field,
            credentials,
            "consumer",
            &customer.id,
            &reception.owner.custom_fields,
            definitions,
            &reception.acknowledged_missing_fields,
        )
        .await?;
        // ERP PUT replaces demographics: preserve all other values from its current snapshot.
        if reception.owner.birth_date.is_some() || reception.owner.sex.is_some() {
            let path = format!("/v1/erp/customers/{}", customer.id);
            let mut current: Value = state
                .field
                .request(Method::GET, &path, credentials, None)
                .await?;
            if [
                "name",
                "nameKana",
                "email",
                "phone",
                "birthDate",
                "sex",
                "address",
            ]
            .iter()
            .any(|key| current.get(key).is_none())
            {
                return Err(ApiError::bad_request(
                    "Fieldの登録済み顧客情報を読み取れませんでした。",
                ));
            }
            if let Some(value) = &reception.owner.birth_date {
                current["birthDate"] = json!(value);
            }
            if let Some(value) = &reception.owner.sex {
                current["sex"] = json!(value);
            }
            let _: Value = state
                .field
                .request(Method::PUT, &path, credentials, Some(current))
                .await?;
        }
    }
    for (index, dog) in reception.dogs.iter().enumerate() {
        let selected_id = reception
            .confirmed_subject_ids
            .as_ref()
            .and_then(|choices| choices.get(index))
            .and_then(Option::as_deref);
        if let Some(subject) = subjects.iter().find(|s| {
            !s.archived
                && s.subject_type == "dog"
                && if reception.confirmed_subject_ids.is_some() {
                    selected_id == Some(s.id.as_str())
                } else {
                    crate::receptions::name_key(&s.name) == crate::receptions::name_key(&dog.name)
                }
        }) {
            merge_values(
                &state.field,
                credentials,
                "customer_subject",
                &subject.id,
                &dog.custom_fields,
                definitions,
                &reception.acknowledged_missing_fields,
            )
            .await?;
            let mut update = serde_json::Map::new();
            if let Some(value) = &dog.birth_date {
                update.insert("birthDate".into(), json!(value));
            }
            if let Some(value) = &dog.note {
                update.insert("note".into(), json!(value));
            }
            if !dog.sex.is_empty() {
                update.insert("sex".into(), json!(dog.sex));
            }
            if !update.is_empty() {
                let _: Value = state
                    .field
                    .request(
                        Method::PUT,
                        &format!("/v1/erp/membership/subjects/{}", subject.id),
                        credentials,
                        Some(Value::Object(update)),
                    )
                    .await?;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn definition(kind: &str) -> CustomField {
        CustomField {
            field_key: "answer".into(),
            entity_type: "consumer".into(),
            field_type: kind.into(),
            label: "追加項目".into(),
            required: true,
            active: true,
            options: Some(vec!["小型".into(), "大型".into()]),
            placeholder: None,
            sort_order: 0,
        }
    }

    #[test]
    fn false_and_zero_are_answers_but_missing_unknown_and_wrong_types_are_not() {
        for (kind, value) in [
            ("boolean", json!(false)),
            ("number", json!(0)),
            ("date", json!("2024-02-29")),
            ("select", json!("小型")),
        ] {
            assert!(validate_custom(
                &[definition(kind)],
                "consumer",
                &BTreeMap::from([("answer".into(), value)])
            )
            .is_ok());
            assert!(validate_custom(&[definition(kind)], "consumer", &Values::new()).is_err());
        }
        for (kind, value) in [
            ("boolean", json!("false")),
            ("number", json!("0")),
            ("date", json!("2025-02-29")),
            ("select", json!("未定義")),
        ] {
            assert!(validate_custom(
                &[definition(kind)],
                "consumer",
                &BTreeMap::from([("answer".into(), value)])
            )
            .is_err());
        }
        assert!(validate_custom(
            &[],
            "consumer",
            &BTreeMap::from([("unknown".into(), json!(true))])
        )
        .is_err());
        assert!(validate_custom(
            &[definition("text")],
            "customer_subject",
            &BTreeMap::from([("answer".into(), json!("value"))])
        )
        .is_err());
    }

    #[test]
    fn returning_answers_forward_only_omitted_fields_of_this_entity() {
        let body = existing_answer_body(
            "customer_subject",
            BTreeMap::from([("age".into(), json!(0))]),
            &[
                "customer_subject.age".into(),
                "customer_subject.breed".into(),
                "consumer.address".into(),
            ],
        );
        assert_eq!(body["values"]["age"], 0);
        assert_eq!(
            body["acknowledgedMissingFields"],
            json!(["customer_subject.breed"])
        );
    }

    #[test]
    fn latest_required_field_is_checked_even_for_returning_guests() {
        let request = serde_json::from_value(json!({
            "owner": {"name": "サンプル 太郎"},
            "dogs": [{"name":"モカ","breed":"柴犬","ageYears":3}],
            "confirmedRules":["vaccination","health","supervision","manners"]
        }))
        .unwrap();
        let reception = crate::receptions::validate_dynamic(request, crate::clock::now()).unwrap();
        let mut definition = ReceptionDefinition {
            reception_fields: vec![ReceptionField {
                field_key: "subject_name".into(),
                enabled: true,
                required: true,
                required_for_self_entry: false,
                label: "愛犬名".into(),
            }],
            custom_field_definitions: vec![],
            membership_plans: vec![],
        };
        assert!(definition.validate(&reception).is_ok());
        // お客さまだけに必須の欄は、スタッフの入力では求めない。
        definition.reception_fields.push(ReceptionField {
            field_key: "customer_phone".into(),
            enabled: true,
            required: false,
            required_for_self_entry: true,
            label: "緊急連絡先".into(),
        });
        assert!(definition.validate(&reception).is_ok());
        definition.reception_fields[1].required = true;
        assert!(definition
            .validate(&reception)
            .unwrap_err()
            .contains("緊急連絡先"));
        definition.reception_fields[1].enabled = false;
        assert!(definition.validate(&reception).is_ok());
    }
}
