//! Field API と Cognito への呼び出し。
//!
//! どれも同期（ブロッキング）呼び出しなので、UI からは必ず
//! `run_blocking` 経由で別スレッドで呼ぶ。トークンはメモリにだけ持ち、
//! ディスクには書かない。

use std::time::Duration;

use serde_json::{Value, json};

/// Web クライアント（apps/client/src/platform/auth/auth-config.ts）と同じ公開クライアント。
const COGNITO_ENDPOINT: &str = "https://cognito-idp.ap-northeast-1.amazonaws.com/";
const COGNITO_CLIENT_ID: &str = "5n3h0du82ll3t02m99gnr8qj27";

const FIELD_API_BASE_URL: &str = "https://tachyon-field-api.txcloud.app";

/// Cafe Edition のスタッフ向け API（tachyon.yml の fieldcafe-api）。
/// 注文・メニュー・顧客はここを通す。Field を直接呼ばない（README の方針）。
const CAFE_API_BASE_URL: &str = "https://fieldcafe-api.txcloud.app";

/// Cafe の店舗が属するプラットフォーム（.env.example の FIELD_CAFE_PLATFORM_ID の既定）。
/// Field Agent を呼ぶときに使う。
const CAFE_PLATFORM_ID: &str = "tn_01hjjn348rn3t49zz6hvmfq67p";

/// 誰でも試せるデモの会社（まどろみ食堂）。Field 本体の「デモで試す」と同じ会社に入る。
const DEMO_TENANT_ID: &str = "tn_01m8f3bmnemvnf3pd3anpjbkpv";

/// デモの会社に入っているときに出す断り書き。
pub const DEMO_NOTE: &str =
    "デモ用の会社です。誰でも触れるので、入力した内容は消えることがあります";

/// デモの会社か。
pub fn is_demo_tenant(id: &str) -> bool {
    id == DEMO_TENANT_ID
}

#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Tenant {
    pub id: String,
    pub name: String,
    pub environment: String,
    pub platform_id: String,
}

fn agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(15))
        .build()
}

/// サインインの結果。リフレッシュトークンは次回起動時の自動サインインに使う。
pub struct Session {
    pub access_token: String,
    pub refresh_token: Option<String>,
}

/// アクセストークンが切れたときに `describe_error` が返す文言。
/// 画面側はこれを見て、リフレッシュトークンで取り直す。
pub const EXPIRED: &str = "サインインの有効期限が切れました。もう一度サインインしてください";

/// Cognito が断ったときの中身。種類（`__type`）で文言や次の画面を決める。
#[derive(Debug)]
struct CognitoFailure {
    kind: String,
    message: Option<String>,
}

/// Cognito を呼ぶ。断られたときは種類をそのまま返す。通信の失敗は文言で返す。
fn cognito_call(target: &str, body: Value) -> Result<Value, Result<CognitoFailure, String>> {
    let response = agent()
        .post(COGNITO_ENDPOINT)
        .set("Content-Type", "application/x-amz-json-1.1")
        .set(
            "X-Amz-Target",
            &format!("AWSCognitoIdentityProviderService.{target}"),
        )
        .send_string(&body.to_string());
    match response {
        Ok(response) => response.into_json().map_err(|e| Err(e.to_string())),
        Err(ureq::Error::Status(_, response)) => {
            let value: Value = response.into_json().unwrap_or(Value::Null);
            let kind = value["__type"].as_str().unwrap_or_default();
            Err(Ok(CognitoFailure {
                kind: kind.rsplit('#').next().unwrap_or_default().to_owned(),
                message: value["message"].as_str().map(str::to_owned),
            }))
        }
        Err(error) => Err(Err(format!("通信できません: {error}"))),
    }
}

fn cognito(target: &str, body: Value) -> Result<Value, String> {
    cognito_call(target, body).map_err(|failure| match failure {
        Ok(failure) => match failure.kind.as_str() {
            "NotAuthorizedException" => REJECTED.into(),
            "UserNotFoundException" => "このアカウントは見つかりません".into(),
            "UserNotConfirmedException" => "アカウントの確認が終わっていません".into(),
            _ => failure
                .message
                .unwrap_or_else(|| "サインインに失敗しました".into()),
        },
        Err(message) => message,
    })
}

fn session_from(value: Value) -> Result<Session, String> {
    if let Some(challenge) = value["ChallengeName"].as_str() {
        return Err(format!(
            "追加の確認（{challenge}）が必要なアカウントです。この試作アプリはまだ対応していません"
        ));
    }
    let result = &value["AuthenticationResult"];
    let access_token = result["AccessToken"]
        .as_str()
        .map(str::to_owned)
        .ok_or("サインイン結果にトークンがありません")?;
    Ok(Session {
        access_token,
        refresh_token: result["RefreshToken"].as_str().map(str::to_owned),
    })
}

/// パスワードでのサインインの結果。認証アプリを設定したアカウントは、
/// 6 桁の確認コードを入れるまで終わらない。
pub enum SignIn {
    Done(Session),
    NeedsCode(CodeChallenge),
}

/// 確認コードの画面で持っておくもの。Cognito の手続きは約 3 分で切れる。
#[derive(Clone, Debug, PartialEq)]
pub struct CodeChallenge {
    session: String,
    username: String,
}

fn sign_in_from(value: Value, typed_username: &str) -> Result<SignIn, String> {
    if value["ChallengeName"].as_str() == Some("SOFTWARE_TOKEN_MFA") {
        let session = value["Session"]
            .as_str()
            .ok_or("サインインの応答が不完全でした")?
            .to_owned();
        let username = value["ChallengeParameters"]["USER_ID_FOR_SRP"]
            .as_str()
            .unwrap_or(typed_username)
            .to_owned();
        return Ok(SignIn::NeedsCode(CodeChallenge { session, username }));
    }
    session_from(value).map(SignIn::Done)
}

/// ID とパスワードで Cognito にサインインする。
pub fn sign_in(username: &str, password: &str) -> Result<SignIn, String> {
    sign_in_from(
        cognito(
            "InitiateAuth",
            json!({
                "AuthFlow": "USER_PASSWORD_AUTH",
                "ClientId": COGNITO_CLIENT_ID,
                "AuthParameters": { "USERNAME": username, "PASSWORD": password },
            }),
        )?,
        username,
    )
}

/// 確認コードが通らなかったとき。`start_over` なら手続きが切れているので、
/// パスワードの入力からやり直してもらう。
#[derive(Debug, PartialEq)]
pub struct CodeFailure {
    pub message: String,
    pub start_over: bool,
}

pub const CODE_MISMATCH: &str =
    "確認コードが正しくありません。認証アプリに表示されている最新の 6 桁を入力してください。";
pub const CODE_EXPIRED: &str = "サインインの手続きが途中で切れました。もう一度お試しください。";

fn code_failure(failure: Result<CognitoFailure, String>) -> CodeFailure {
    let failure = match failure {
        Ok(failure) => failure,
        Err(message) => {
            return CodeFailure {
                message,
                start_over: false,
            };
        }
    };
    match failure.kind.as_str() {
        "CodeMismatchException" => CodeFailure {
            message: CODE_MISMATCH.into(),
            start_over: false,
        },
        "NotAuthorizedException" | "ExpiredCodeException" => CodeFailure {
            message: CODE_EXPIRED.into(),
            start_over: true,
        },
        _ => CodeFailure {
            message: failure
                .message
                .unwrap_or_else(|| "サインインに失敗しました".into()),
            start_over: false,
        },
    }
}

fn respond_body(challenge: &CodeChallenge, code: &str) -> Value {
    json!({
        "ChallengeName": "SOFTWARE_TOKEN_MFA",
        "ClientId": COGNITO_CLIENT_ID,
        "Session": challenge.session,
        "ChallengeResponses": {
            "USERNAME": challenge.username,
            "SOFTWARE_TOKEN_MFA_CODE": code,
        },
    })
}

/// 入力から数字だけを残す（貼り付けた空白などを落とす）。6 桁そろえば送れる。
pub fn code_digits(input: &str) -> String {
    input.chars().filter(char::is_ascii_digit).take(6).collect()
}

/// 認証アプリの 6 桁で、パスワードのサインインを終える。
pub fn confirm_code(challenge: &CodeChallenge, code: &str) -> Result<Session, CodeFailure> {
    let value = cognito_call("RespondToAuthChallenge", respond_body(challenge, code))
        .map_err(code_failure)?;
    session_from(value).map_err(|message| CodeFailure {
        message,
        start_over: true,
    })
}

/// 保存しておいたリフレッシュトークンで、新しいアクセストークンを取る。
pub fn refresh(refresh_token: &str) -> Result<Session, String> {
    session_from(
        cognito(
            "InitiateAuth",
            json!({
                "AuthFlow": "REFRESH_TOKEN_AUTH",
                "ClientId": COGNITO_CLIENT_ID,
                "AuthParameters": { "REFRESH_TOKEN": refresh_token },
            }),
        )
        .map_err(|error| {
            // 断られた（期限切れ・取り消し済み）ときだけ EXPIRED。通信の失敗はそのまま返す。
            if error == REJECTED {
                EXPIRED.to_owned()
            } else {
                error
            }
        })?,
    )
    .map_err(|_| EXPIRED.to_owned())
}

// ---------------------------------------------------------------- デモで試す
//
// Field API の公開の入口（POST /v1/public/demo/login）が、デモ用のアカウントで
// Cognito にサインインした結果をそのまま返す。パスワードはアプリに持たない。
// 返ってくる形は InitiateAuth と同じなので、保存と更新もパスワードのときと同じ。

pub const DEMO_BUSY: &str = "デモの利用が混み合っています。少し待ってからもう一度お試しください";
pub const DEMO_UNAVAILABLE: &str = "デモを今は使えません";

/// 断られたときの文言。429 は回数の上限、それ以外は使えないとだけ言う。
fn demo_failure(status: u16) -> String {
    if status == 429 {
        DEMO_BUSY.into()
    } else {
        DEMO_UNAVAILABLE.into()
    }
}

fn demo_session_from(value: Value) -> Result<Session, String> {
    session_from(value).map_err(|_| DEMO_UNAVAILABLE.to_owned())
}

/// デモ用のアカウントでサインインする。
pub fn sign_in_demo() -> Result<Session, String> {
    let response = agent()
        .post(&format!("{FIELD_API_BASE_URL}/v1/public/demo/login"))
        .set("Accept", "application/json")
        .call();
    match response {
        Ok(response) => demo_session_from(
            response
                .into_json()
                .map_err(|_| DEMO_UNAVAILABLE.to_owned())?,
        ),
        Err(ureq::Error::Status(status, _)) => Err(demo_failure(status)),
        Err(ureq::Error::Transport(transport)) => Err(format!("通信できません: {transport}")),
    }
}

// ---------------------------------------------------------------- Google・パスキー
//
// Cognito のマネージドログインの画面を iOS のサインイン用ブラウザで開き、
// 認可コード＋PKCE で受け取る（tachyonfield の hosted-sign-in.ts、
// field-exec-ios の WebSignIn と同じ流れ）。受け取るトークンはパスワードの
// ときと同じなので、保存と更新もこれまでどおり。

/// マネージドログインのドメイン（Field 本体と同じユーザープール）。
const AUTH_DOMAIN: &str = "https://auth-pool.n1.tachy.one";
/// サインインが終わったあとに戻ってくる先。app client の戻り先に登録が要る
/// （tachyonfield の tachyon.yml、fieldv2-public-pkce）。
pub const WEB_SIGN_IN_SCHEME: &str = "fieldcafe-staff";
const WEB_SIGN_IN_REDIRECT: &str = "fieldcafe-staff://auth/callback";
const WEB_SIGN_IN_SCOPES: &str = "openid email profile aws.cognito.signin.user.admin";

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum WebMethod {
    Google,
    Passkey,
}

/// ブラウザで開くサインイン 1 回分。`state` と `verifier` は、戻ってきたときの
/// 照合とトークンの受け取りに使う。
#[derive(Clone, Debug, PartialEq)]
pub struct WebSignIn {
    pub url: String,
    state: String,
    verifier: String,
}

fn random_value(bytes: usize) -> Result<String, String> {
    use base64::Engine;
    use ring::rand::{SecureRandom, SystemRandom};
    let mut buffer = vec![0u8; bytes];
    SystemRandom::new()
        .fill(&mut buffer)
        .map_err(|_| "サインインの準備ができませんでした".to_owned())?;
    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(buffer))
}

fn code_challenge(verifier: &str) -> String {
    use base64::Engine;
    let digest = ring::digest::digest(&ring::digest::SHA256, verifier.as_bytes());
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(digest.as_ref())
}

fn url_encode(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || b"-._~".contains(&byte) {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn url_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => out.push(b' '),
            b'%' if i + 2 < bytes.len() => {
                let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).ok();
                match hex.and_then(|hex| u8::from_str_radix(hex, 16).ok()) {
                    Some(byte) => {
                        out.push(byte);
                        i += 2;
                    }
                    None => out.push(b'%'),
                }
            }
            byte => out.push(byte),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn web_sign_in_url(method: WebMethod, challenge: &str, state: &str) -> String {
    let mut parameters = vec![
        ("client_id", COGNITO_CLIENT_ID),
        ("code_challenge", challenge),
        ("code_challenge_method", "S256"),
        ("lang", "ja"),
        ("redirect_uri", WEB_SIGN_IN_REDIRECT),
        ("response_type", "code"),
        ("scope", WEB_SIGN_IN_SCOPES),
        ("state", state),
    ];
    match method {
        // Cognito の画面を飛ばして Google へ。複数の Google アカウントから選べるようにする。
        WebMethod::Google => {
            parameters.push(("identity_provider", "Google"));
            parameters.push(("prompt", "select_account"));
        }
        // 前のサインインが残っていても、パスキーを使う画面を必ず出す。
        WebMethod::Passkey => parameters.push(("prompt", "login")),
    }
    let query = parameters
        .iter()
        .map(|(key, value)| format!("{key}={}", url_encode(value)))
        .collect::<Vec<_>>()
        .join("&");
    format!("{AUTH_DOMAIN}/oauth2/authorize?{query}")
}

/// Google またはパスキーでのサインインを始める。返った `url` をブラウザで開く。
pub fn start_web_sign_in(method: WebMethod) -> Result<WebSignIn, String> {
    let verifier = random_value(64)?;
    let state = random_value(32)?;
    Ok(WebSignIn {
        url: web_sign_in_url(method, &code_challenge(&verifier), &state),
        state,
        verifier,
    })
}

const WEB_SIGN_IN_FAILED: &str = "サインインできませんでした。もう一度お試しください。";

/// 戻ってきた URL から認可コードを取り出す。始めたときのものと照合する。
pub fn code_from_callback(request: &WebSignIn, callback: &str) -> Result<String, String> {
    let (base, query) = callback.split_once('?').unwrap_or((callback, ""));
    if base != WEB_SIGN_IN_REDIRECT {
        return Err(WEB_SIGN_IN_FAILED.into());
    }
    let query = query.split('#').next().unwrap_or_default();
    let item = |name: &str| {
        query.split('&').find_map(|pair| {
            let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
            (key == name).then(|| url_decode(value))
        })
    };
    if item("state").as_deref() != Some(request.state.as_str()) {
        return Err(WEB_SIGN_IN_FAILED.into());
    }
    if item("error").is_some() {
        return Err(WEB_SIGN_IN_FAILED.into());
    }
    item("code")
        .filter(|code| !code.is_empty())
        .ok_or_else(|| WEB_SIGN_IN_FAILED.into())
}

fn session_from_token_response(value: Value) -> Result<Session, String> {
    let access_token = value["access_token"]
        .as_str()
        .map(str::to_owned)
        .ok_or("サインイン結果にトークンがありません")?;
    Ok(Session {
        access_token,
        refresh_token: value["refresh_token"].as_str().map(str::to_owned),
    })
}

fn token_form<'a>(request: &'a WebSignIn, code: &'a str) -> [(&'static str, &'a str); 5] {
    [
        ("grant_type", "authorization_code"),
        ("client_id", COGNITO_CLIENT_ID),
        ("code", code),
        ("redirect_uri", WEB_SIGN_IN_REDIRECT),
        ("code_verifier", request.verifier.as_str()),
    ]
}

/// 認可コードをトークンに替えて、サインインを終える。
pub fn finish_web_sign_in(request: &WebSignIn, code: &str) -> Result<Session, String> {
    let response = agent()
        .post(&format!("{AUTH_DOMAIN}/oauth2/token"))
        .send_form(&token_form(request, code));
    match response {
        Ok(response) => {
            session_from_token_response(response.into_json().map_err(|e| e.to_string())?)
        }
        Err(ureq::Error::Status(..)) => Err(WEB_SIGN_IN_FAILED.into()),
        Err(error) => Err(format!("通信できません: {error}")),
    }
}

/// Cognito がトークンやパスワードを受け付けなかったときの文言（`cognito` が返す）。
const REJECTED: &str = "メールアドレスかパスワードが違います";

/// サインアウト時に、リフレッシュトークンを Cognito 側でも使えなくする。
pub fn revoke(refresh_token: &str) {
    let _ = cognito(
        "RevokeToken",
        json!({ "ClientId": COGNITO_CLIENT_ID, "Token": refresh_token }),
    );
}

fn field_request(
    method: &str,
    path: &str,
    token: &str,
    operator_id: &str,
    platform_id: &str,
) -> ureq::Request {
    agent()
        .request(method, &format!("{FIELD_API_BASE_URL}{path}"))
        .set("Authorization", &format!("Bearer {token}"))
        .set("x-operator-id", operator_id)
        .set("x-platform-id", platform_id)
        .set("Accept", "application/json")
}

fn describe_error(error: ureq::Error) -> String {
    match error {
        ureq::Error::Status(401, _) => EXPIRED.into(),
        ureq::Error::Status(403, response) => {
            let body: Value = response.into_json().unwrap_or(Value::Null);
            match (body["code"].as_str(), body["message"].as_str()) {
                (Some(code), Some(message)) => {
                    format!("この操作の権限がありません（{code}: {message}）")
                }
                _ => "この操作の権限がありません".into(),
            }
        }
        ureq::Error::Status(status, response) => {
            let body: Value = response.into_json().unwrap_or(Value::Null);
            let message = body["message"]
                .as_str()
                .or_else(|| body["error"].as_str())
                .unwrap_or("");
            format!("Field API がエラーを返しました（{status}）{message}")
        }
        ureq::Error::Transport(transport) => format!("通信できません: {transport}"),
    }
}

fn cafe_request(method: &str, path: &str, token: &str, store_id: Option<&str>) -> ureq::Request {
    let request = agent()
        .request(method, &format!("{CAFE_API_BASE_URL}{path}"))
        .set("Authorization", &format!("Bearer {token}"))
        .set("Accept", "application/json");
    match store_id {
        Some(id) => request.set("x-operator-id", id),
        None => request,
    }
}

/// 店舗が属するプラットフォーム。Cafe API が教えてくれればそれ（デモの会社は Cafe とは
/// 別のプラットフォーム）、なければこれまでどおり Cafe のもの。
fn store_platform_id(store: &Value) -> String {
    store["platformId"]
        .as_str()
        .map(str::trim)
        .filter(|id| id.starts_with("tn_") && id.len() > 3)
        .unwrap_or(CAFE_PLATFORM_ID)
        .to_owned()
}

/// サインインした人が扱える店舗（desktop の fetchStores と同じ GET /v1/session）。
pub fn list_tenants(token: &str) -> Result<Vec<Tenant>, String> {
    let body: Value = cafe_request("GET", "/v1/session", token, None)
        .call()
        .map_err(describe_error)?
        .into_json()
        .map_err(|e| format!("応答を読めません: {e}"))?;
    let mut stores: Vec<Tenant> = body["stores"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|store| {
            Some(Tenant {
                id: store["id"].as_str()?.to_owned(),
                name: store["name"].as_str()?.trim().to_owned(),
                environment: "production".to_owned(),
                platform_id: store_platform_id(store),
            })
        })
        .collect();
    stores.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(stores)
}

/// スタッフが売れるメニュー（GET /v1/menu?scope=staff）。お客さまのメニューに公開していない
/// 商品も入る。
pub fn fetch_menu(token: &str, tenant: &Tenant) -> Result<Value, String> {
    cafe_request("GET", "/v1/menu?scope=staff", token, Some(&tenant.id))
        .call()
        .map_err(describe_error)?
        .into_json()
        .map_err(|e| format!("応答を読めません: {e}"))
}

/// 注文入力の「おすすめ」（POST /v1/menu/recommendations）。AI が選んだ商品 ID を
/// 確率の高い順に返す。AI が使えないときは空になる。
pub fn fetch_recommendations(
    token: &str,
    tenant: &Tenant,
    body: &Value,
) -> Result<Vec<String>, String> {
    let value: Value = cafe_request("POST", "/v1/menu/recommendations", token, Some(&tenant.id))
        .send_json(body.clone())
        .map_err(describe_error)?
        .into_json()
        .map_err(|e| format!("応答を読めません: {e}"))?;
    Ok(value["items"]
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item["id"].as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default())
}

pub fn fetch_product_selections(token: &str, tenant: &Tenant, id: &str) -> Result<Value, String> {
    cafe_request(
        "GET",
        &format!("/v1/menu/selections/{id}"),
        token,
        Some(&tenant.id),
    )
    .call()
    .map_err(describe_error)?
    .into_json()
    .map_err(|e| format!("応答を読めません: {e}"))
}

/// 1 品に付いている選択肢（HOT・ICE など）を、直せる形で読む
/// （GET /v1/menu/items/{id}/selections）。
pub fn fetch_menu_item_choices(
    token: &str,
    tenant: &Tenant,
    item_id: &str,
) -> Result<Value, String> {
    cafe_request(
        "GET",
        &format!("/v1/menu/items/{item_id}/selections"),
        token,
        Some(&tenant.id),
    )
    .call()
    .map_err(describe_error)?
    .into_json()
    .map_err(|e| format!("応答を読めません: {e}"))
}

/// 1 品の種類（ブルーベリー・キウイなど）を、直せる形で読む
/// （GET /v1/menu/items/{id}/variants）。止めたもの（ARCHIVED）も入っている。
pub fn fetch_menu_item_variants(
    token: &str,
    tenant: &Tenant,
    item_id: &str,
) -> Result<Value, String> {
    cafe_request(
        "GET",
        &format!("/v1/menu/items/{item_id}/variants"),
        token,
        Some(&tenant.id),
    )
    .call()
    .map_err(describe_error)?
    .into_json()
    .map_err(|e| format!("応答を読めません: {e}"))
}

/// メニューを 1 件足す・直す（desktop の MenuAdmin と同じ POST /v1/menu/items、
/// PATCH /v1/menu/items/{id}）。保存したあとの 1 件が返る。
pub fn save_menu_item(
    token: &str,
    tenant: &Tenant,
    item_id: Option<&str>,
    body: &Value,
) -> Result<Value, String> {
    let request = match item_id {
        Some(id) => cafe_request(
            "PATCH",
            &format!("/v1/menu/items/{id}"),
            token,
            Some(&tenant.id),
        ),
        None => cafe_request("POST", "/v1/menu/items", token, Some(&tenant.id)),
    };
    request
        .send_json(body.clone())
        .map_err(describe_error)?
        .into_json()
        .map_err(|e| format!("応答を読めません: {e}"))
}

/// その品が売り切れかどうか（GET /v1/menu/products/{店頭の商品 id}/availability）。
pub fn fetch_sold_out(token: &str, tenant: &Tenant, product_id: &str) -> Result<bool, String> {
    let body: Value = cafe_request(
        "GET",
        &format!("/v1/menu/products/{product_id}/availability"),
        token,
        Some(&tenant.id),
    )
    .call()
    .map_err(describe_error)?
    .into_json()
    .map_err(|e| format!("応答を読めません: {e}"))?;
    body["soldOut"]
        .as_bool()
        .ok_or_else(|| "売り切れかどうかを読み取れませんでした".to_owned())
}

/// 売り切れにする・戻す（PUT 同上）。お客さまの注文画面にもすぐ効く。
pub fn set_sold_out(
    token: &str,
    tenant: &Tenant,
    product_id: &str,
    sold_out: bool,
) -> Result<bool, String> {
    let body: Value = cafe_request(
        "PUT",
        &format!("/v1/menu/products/{product_id}/availability"),
        token,
        Some(&tenant.id),
    )
    .send_json(serde_json::json!({ "soldOut": sold_out }))
    .map_err(describe_error)?
    .into_json()
    .map_err(|e| format!("応答を読めません: {e}"))?;
    body["soldOut"]
        .as_bool()
        .ok_or_else(|| "売り切れかどうかを読み取れませんでした".to_owned())
}

/// メニューの写真を付ける・差し替える。預け先をもらって中身を上げ、最後に確定する
/// （desktop の uploadMenuPhoto と同じ手順）。写真の付いた 1 件が返る。
pub fn upload_menu_photo(
    token: &str,
    tenant: &Tenant,
    item_id: &str,
    content_type: &str,
    bytes: &[u8],
) -> Result<Value, String> {
    let base = format!("/v1/menu/items/{item_id}/images");
    let pending: Value = cafe_request(
        "POST",
        &format!("{base}/upload-url"),
        token,
        Some(&tenant.id),
    )
    .send_json(json!({ "contentType": content_type, "size": bytes.len() }))
    .map_err(describe_error)?
    .into_json()
    .map_err(|e| format!("応答を読めません: {e}"))?;
    let (Some(url), Some(key)) = (
        pending["uploadUrl"].as_str(),
        pending["storageKey"].as_str(),
    ) else {
        return Err("写真の預け先が返ってきませんでした".into());
    };
    // 署名付きの預け先なので、サインインの資格は付けない。
    ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(120))
        .build()
        .put(url)
        .set("Content-Type", content_type)
        .send_bytes(bytes)
        .map_err(|e| format!("写真を上げられませんでした: {e}"))?;
    cafe_request("POST", &format!("{base}/confirm"), token, Some(&tenant.id))
        .send_json(json!({ "storageKey": key }))
        .map_err(describe_error)?
        .into_json()
        .map_err(|e| format!("応答を読めません: {e}"))
}

/// 並び順のカテゴリ（GET /v1/menu/categories）。
pub fn fetch_categories(token: &str, tenant: &Tenant) -> Result<Value, String> {
    cafe_request("GET", "/v1/menu/categories", token, Some(&tenant.id))
        .call()
        .map_err(describe_error)?
        .into_json()
        .map_err(|e| format!("応答を読めません: {e}"))
}

/// 並べたい順にカテゴリを送り、足す・名前を変える・並べ替えるをまとめて行う
/// （PUT /v1/menu/categories）。保存したあとの一覧が返る。
pub fn save_categories(token: &str, tenant: &Tenant, body: &Value) -> Result<Value, String> {
    cafe_request("PUT", "/v1/menu/categories", token, Some(&tenant.id))
        .send_json(body.clone())
        .map_err(describe_error)?
        .into_json()
        .map_err(|e| format!("応答を読めません: {e}"))
}

/// 選択肢セットの一覧（GET /v1/menu/option-presets）。`items` にセットが並ぶ。
/// 使えない会社（機能が開いていない）では Err になる。
pub fn fetch_option_presets(token: &str, tenant: &Tenant) -> Result<Value, String> {
    cafe_request("GET", "/v1/menu/option-presets", token, Some(&tenant.id))
        .call()
        .map_err(describe_error)?
        .into_json()
        .map_err(|e| format!("応答を読めません: {e}"))
}

/// 選択肢セットを作る・直す（POST /v1/menu/option-presets、PATCH …/{id}）。
/// 直すと、当てているメニューの選択肢も書き換わる。保存したセットが返る。
pub fn save_option_preset(
    token: &str,
    tenant: &Tenant,
    preset_id: Option<&str>,
    body: &Value,
) -> Result<Value, String> {
    let request = match preset_id {
        Some(id) => cafe_request(
            "PATCH",
            &format!("/v1/menu/option-presets/{id}"),
            token,
            Some(&tenant.id),
        ),
        None => cafe_request("POST", "/v1/menu/option-presets", token, Some(&tenant.id)),
    };
    request
        .send_json(body.clone())
        .map_err(describe_error)?
        .into_json()
        .map_err(|e| format!("応答を読めません: {e}"))
}

/// 選択肢セットを消す（DELETE /v1/menu/option-presets/{id}）。当てていたメニューの
/// 選択肢は、そのメニューだけのものとして残る。
pub fn delete_option_preset(token: &str, tenant: &Tenant, preset_id: &str) -> Result<(), String> {
    cafe_request(
        "DELETE",
        &format!("/v1/menu/option-presets/{preset_id}"),
        token,
        Some(&tenant.id),
    )
    .call()
    .map_err(describe_error)?;
    Ok(())
}

/// メニュー表の写真から、メニューの候補を読み取る（POST /v1/menu/extract）。
/// 何も登録しない。候補（name・price・category・description）が返る。
pub fn extract_menu(
    token: &str,
    tenant: &Tenant,
    content_type: &str,
    bytes: &[u8],
) -> Result<Value, String> {
    cafe_request("POST", "/v1/menu/extract", token, Some(&tenant.id))
        .timeout(Duration::from_secs(120))
        .set("Content-Type", content_type)
        .send_bytes(bytes)
        .map_err(describe_error)?
        .into_json()
        .map_err(|e| format!("応答を読めません: {e}"))
}

/// メニューを 1 件消す（DELETE /v1/menu/items/{id}）。応答に本文は無い。
pub fn delete_menu_item(token: &str, tenant: &Tenant, item_id: &str) -> Result<(), String> {
    cafe_request(
        "DELETE",
        &format!("/v1/menu/items/{item_id}"),
        token,
        Some(&tenant.id),
    )
    .call()
    .map_err(describe_error)?;
    Ok(())
}

/// 進行中の注文と、今日お渡しまで終わった注文（GET /v1/orders?scope=today）。
pub fn fetch_todays_orders(token: &str, tenant: &Tenant) -> Result<Vec<Value>, String> {
    let mut body: Value = cafe_request("GET", "/v1/orders?scope=today", token, Some(&tenant.id))
        .call()
        .map_err(describe_error)?
        .into_json()
        .map_err(|e| format!("応答を読めません: {e}"))?;
    match body["orders"].take() {
        Value::Array(orders) => Ok(orders),
        _ => Err("応答の形が想定と違います".into()),
    }
}

/// スタッフが入れた注文を出す（POST /v1/orders、channel は staff）。
pub fn place_order(token: &str, tenant: &Tenant, body: &Value) -> Result<Value, String> {
    cafe_request("POST", "/v1/orders", token, Some(&tenant.id))
        .send_json(body.clone())
        .map_err(describe_error)?
        .into_json()
        .map_err(|e| format!("応答を読めません: {e}"))
}

/// 注文を次の段階へ進める（desktop の OrderQueue と同じ POST /v1/orders/{id}/{transition}）。
pub fn advance_order(
    token: &str,
    tenant: &Tenant,
    order_id: &str,
    transition: &str,
) -> Result<Value, String> {
    cafe_request(
        "POST",
        &format!("/v1/orders/{order_id}/{transition}"),
        token,
        Some(&tenant.id),
    )
    .send_json(json!({}))
    .map_err(describe_error)?
    .into_json()
    .map_err(|e| format!("応答を読めません: {e}"))
}

/// この会社のお店（Field の店舗）の一覧（GET /v1/order-stores）。
pub fn fetch_order_stores(
    token: &str,
    tenant: &Tenant,
) -> Result<Vec<crate::order_store::PhysicalStore>, String> {
    cafe_request("GET", "/v1/order-stores", token, Some(&tenant.id))
        .call()
        .map_err(describe_error)?
        .into_json()
        .map_err(|e| format!("応答を読めません: {e}"))
}

/// その日に受けた注文の集計（GET /v1/counter/day）。`date` は `YYYY-MM-DD`。
/// `store_id` が空なら、お店の入っていない注文の分（Field の締めと同じ分け方）。
pub fn fetch_day(
    token: &str,
    tenant: &Tenant,
    date: &str,
    store_id: &str,
) -> Result<Value, String> {
    let store_id: String = store_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_')
        .collect();
    cafe_request(
        "GET",
        &format!("/v1/counter/day?date={date}&store_id={store_id}"),
        token,
        Some(&tenant.id),
    )
    .call()
    .map_err(describe_error)?
    .into_json()
    .map_err(|e| format!("応答を読めません: {e}"))
}

/// 店の注文ボードの段階（GET /v1/order-board）。
pub fn fetch_order_board(token: &str, tenant: &Tenant) -> Result<Value, String> {
    cafe_request("GET", "/v1/order-board", token, Some(&tenant.id))
        .call()
        .map_err(describe_error)?
        .into_json()
        .map_err(|e| format!("応答を読めません: {e}"))
}

/// 注文ボードの段階を保存する（PUT /v1/order-board）。ほかの端末が先に変えていたら断られる。
pub fn save_order_board(token: &str, tenant: &Tenant, body: &Value) -> Result<Value, String> {
    cafe_request("PUT", "/v1/order-board", token, Some(&tenant.id))
        .send_json(body.clone())
        .map_err(describe_error)?
        .into_json()
        .map_err(|e| format!("応答を読めません: {e}"))
}

/// 注文を次の段階へ進める（POST /v1/orders/{id}/board-advance）。`from_stage_id` は
/// 画面に出ていた段階。ほかの端末が先に進めていたら、進めずに今の注文を返す。
pub fn advance_board_stage(
    token: &str,
    tenant: &Tenant,
    order_id: &str,
    from_stage_id: &str,
) -> Result<Value, String> {
    cafe_request(
        "POST",
        &format!("/v1/orders/{order_id}/board-advance"),
        token,
        Some(&tenant.id),
    )
    .send_json(json!({ "fromStageId": from_stage_id }))
    .map_err(describe_error)?
    .into_json()
    .map_err(|e| format!("応答を読めません: {e}"))
}

/// 注文を前の段階へ戻す（POST /v1/orders/{id}/board-back）。押し間違いを直す。
/// お渡し済みから戻すと、Field が在庫を取り置きに戻す。戻した注文を返す。
pub fn back_board_stage(
    token: &str,
    tenant: &Tenant,
    order_id: &str,
    from_stage_id: &str,
) -> Result<Value, String> {
    cafe_request(
        "POST",
        &format!("/v1/orders/{order_id}/board-back"),
        token,
        Some(&tenant.id),
    )
    .send_json(json!({ "fromStageId": from_stage_id }))
    .map_err(describe_error)?
    .into_json()
    .map_err(|e| format!("応答を読めません: {e}"))
}

/// 注文の品目 1 つを「出した」にする、または取り消す（POST /v1/orders/{id}/board-served）。
/// 今の「出した」品目を `servedItemIds` で返す。
pub fn mark_item_served(
    token: &str,
    tenant: &Tenant,
    order_id: &str,
    item_id: &str,
    served: bool,
) -> Result<Value, String> {
    cafe_request(
        "POST",
        &format!("/v1/orders/{order_id}/board-served"),
        token,
        Some(&tenant.id),
    )
    .send_json(json!({ "itemId": item_id, "served": served }))
    .map_err(describe_error)?
    .into_json()
    .map_err(|e| format!("応答を読めません: {e}"))
}

/// 注文の明細を、訂正に使う形で読む（desktop の CounterOrderEditor と同じ
/// GET /v1/orders/{id}/counter）。明細の `itemId` と、同時編集を見分ける `version` が入る。
pub fn fetch_counter_order(token: &str, tenant: &Tenant, order_id: &str) -> Result<Value, String> {
    cafe_request(
        "GET",
        &format!("/v1/orders/{order_id}/counter"),
        token,
        Some(&tenant.id),
    )
    .call()
    .map_err(describe_error)?
    .into_json()
    .map_err(|e| format!("応答を読めません: {e}"))
}

/// 確定した注文のテーブル番号・来店区分・客層を読む（GET /v1/orders/{id}/details）。
pub fn fetch_order_details(token: &str, tenant: &Tenant, order_id: &str) -> Result<Value, String> {
    cafe_request(
        "GET",
        &format!("/v1/orders/{order_id}/details"),
        token,
        Some(&tenant.id),
    )
    .call()
    .map_err(describe_error)?
    .into_json()
    .map_err(|e| format!("応答を読めません: {e}"))
}

/// 確定した注文のテーブル番号・来店区分・客層・メモを置き換える（PUT /v1/orders/{id}/details）。
/// 同じ内容を何度送っても結果は同じ。
pub fn save_order_details(
    token: &str,
    tenant: &Tenant,
    order_id: &str,
    body: &Value,
) -> Result<Value, String> {
    cafe_request(
        "PUT",
        &format!("/v1/orders/{order_id}/details"),
        token,
        Some(&tenant.id),
    )
    .send_json(body.clone())
    .map_err(describe_error)?
    .into_json()
    .map_err(|e| format!("応答を読めません: {e}"))
}

/// 訂正が失敗したときの中身。`uncertain` は「Field に届いて成立したかもしれない」失敗
/// （通信の途切れ・タイムアウト・5xx）。そのときは同じ本文でもう一度送れば、
/// Field が同じ `requestKey` を見て最初の結果を返す。4xx は断られたと確定している。
#[derive(Clone, Debug, PartialEq)]
pub struct AmendFailure {
    pub message: String,
    pub uncertain: bool,
}

/// 失敗が「成立したか分からない」ものか。4xx だけが、断られたと確定している。
fn outcome_is_uncertain(error: &ureq::Error) -> bool {
    match error {
        ureq::Error::Status(status, _) => *status >= 500,
        ureq::Error::Transport(_) => true,
    }
}

/// 注文の数量を訂正する（POST /v1/orders/{id}/amend）。数量 0 の明細は取り消しになる。
///
/// 外側の `Err` はトークン切れ（[`EXPIRED`]）だけで、呼び出し側が取り直してやり直す。
/// それ以外の失敗は内側に入れ、成立したか分からないものかどうかを添える。
/// 店頭での会計を記録する（POST /v1/orders/{id}/counter-payment）。
/// 店頭の会計を取り消して、未会計に戻す（POST /v1/orders/{id}/counter-payment-void）。
pub fn void_payment(
    token: &str,
    tenant: &Tenant,
    order_id: &str,
    body: &Value,
) -> Result<Value, String> {
    cafe_request(
        "POST",
        &format!("/v1/orders/{order_id}/counter-payment-void"),
        token,
        Some(&tenant.id),
    )
    .send_json(body.clone())
    .map_err(describe_error)?
    .into_json()
    .map_err(|e| format!("応答を読めません: {e}"))
}

/// 未会計の注文全体を値引きする（POST /v1/orders/{id}/counter-discount）。
/// 円か % のどちらか 1 つ。どちらも無ければ手で入れた値引きを外す。入れ直すと置き換わる。
pub fn discount_order(
    token: &str,
    tenant: &Tenant,
    order_id: &str,
    body: &Value,
) -> Result<Value, String> {
    cafe_request(
        "POST",
        &format!("/v1/orders/{order_id}/counter-discount"),
        token,
        Some(&tenant.id),
    )
    .send_json(body.clone())
    .map_err(describe_error)?
    .into_json()
    .map_err(|e| format!("応答を読めません: {e}"))
}

pub fn pay_order(
    token: &str,
    tenant: &Tenant,
    order_id: &str,
    body: &Value,
) -> Result<Value, String> {
    cafe_request(
        "POST",
        &format!("/v1/orders/{order_id}/counter-payment"),
        token,
        Some(&tenant.id),
    )
    .send_json(body.clone())
    .map_err(describe_error)?
    .into_json()
    .map_err(|e| format!("応答を読めません: {e}"))
}

pub fn amend_order(
    token: &str,
    tenant: &Tenant,
    order_id: &str,
    body: &Value,
) -> Result<Result<Value, AmendFailure>, String> {
    let response = cafe_request(
        "POST",
        &format!("/v1/orders/{order_id}/amend"),
        token,
        Some(&tenant.id),
    )
    .send_json(body.clone());
    settle(response)
}

/// 会計済みの注文に足した品目を、新しい注文として出す（POST /v1/orders）。
/// 注文は送るたびに新しくできるので、成立したか分からない失敗は送り直さない。
pub fn place_follow_up(
    token: &str,
    tenant: &Tenant,
    body: &Value,
) -> Result<Result<Value, AmendFailure>, String> {
    settle(cafe_request("POST", "/v1/orders", token, Some(&tenant.id)).send_json(body.clone()))
}

/// 応答を、成立・断られた・成立したか分からない、に分ける。
fn settle(
    response: Result<ureq::Response, ureq::Error>,
) -> Result<Result<Value, AmendFailure>, String> {
    match response {
        Ok(response) => Ok(response.into_json().map_err(|e| AmendFailure {
            // 応答が読めないだけで、成立しているかもしれない。
            message: format!("応答を読めません: {e}"),
            uncertain: true,
        })),
        Err(ureq::Error::Status(401, _)) => Err(EXPIRED.into()),
        Err(error) => {
            let uncertain = outcome_is_uncertain(&error);
            Ok(Err(AmendFailure {
                message: describe_error(error),
                uncertain,
            }))
        }
    }
}

/// 機能の一覧を取る。応答の `list_key`（`items` など）に入った配列を返す。
/// 配列がそのまま返る API にも対応する。
///
/// 応答に `hasMore: true` があれば `offset` を進めて続きも読み、全部をつなげて返す
/// （画面の検索は手元の行で絞り込むので、読み残すと見つからなくなる）。
/// 読みすぎを防ぐため `MAX_PAGES` ページで止める。
pub fn fetch_list(
    token: &str,
    tenant: &Tenant,
    path: &str,
    list_key: &str,
) -> Result<Vec<Value>, String> {
    const MAX_PAGES: usize = 20;
    let mut list = Vec::new();
    for _ in 0..MAX_PAGES {
        let page_path = if list.is_empty() {
            path.to_owned()
        } else {
            let joiner = if path.contains('?') { '&' } else { '?' };
            format!("{path}{joiner}offset={}", list.len())
        };
        let body: Value = cafe_request("GET", &page_path, token, Some(&tenant.id))
            .call()
            .map_err(describe_error)?
            .into_json()
            .map_err(|e| format!("応答を読めません: {e}"))?;
        let (items, has_more) = match body {
            Value::Array(items) => (items, false),
            mut body => {
                let has_more = body["hasMore"]
                    .as_bool()
                    .or_else(|| body["has_more"].as_bool());
                match body[list_key].take() {
                    Value::Array(items) => (items, has_more.unwrap_or(false)),
                    _ => return Err("応答の形が想定と違います".into()),
                }
            }
        };
        let got = items.len();
        list.extend(items);
        if !has_more || got == 0 {
            break;
        }
    }
    Ok(list)
}

/// 1 件を取り直す（一覧の応答には入っていない項目を詳細で出すため）。
pub fn fetch_record(token: &str, tenant: &Tenant, path: &str) -> Result<Value, String> {
    cafe_request("GET", path, token, Some(&tenant.id))
        .call()
        .map_err(describe_error)?
        .into_json()
        .map_err(|e| format!("応答を読めません: {e}"))
}

/// Field Agent の execute だけを流す Worker。本番 API は応答をため込む（Lambda）ので、
/// Web 版（apps/client/src/api/field-stream-url.ts）と同じくこちらへ送る。
const AGENT_STREAM_BASE_URL: &str = "https://field-agent-stream.txcloud.app";

/// Field Agent から届いた 1 つの知らせ。
pub enum AgentEvent {
    /// 返事の文の続き。`kind` が変わったら別の段落として扱う。
    Text { kind: String, text: String },
    /// 操作を始めた。
    ToolStart { id: String, label: String },
    /// 操作が終わった。
    ToolDone { id: String, label: String, ok: bool },
    /// 最後のまとめ（文として流れてこなかったときだけ出す）。
    Completion(String),
    /// 途中で失敗した。
    Failed(String),
    /// アクセストークンを取り直した。画面側はこれを覚えておく。
    Renewed(String),
    /// 添付ファイルを Field へ上げ終えた。次の回からもこの会話で使えるよう覚えておく。
    Attached(Vec<AgentFile>),
}

/// Field Agent の会話を 1 つ作り、その ID（`as_…`）を返す。
pub fn agent_session(token: &str, tenant: &Tenant) -> Result<String, String> {
    let value: Value = field_request(
        "POST",
        "/v1/field/agent/sessions",
        token,
        &tenant.id,
        &tenant.platform_id,
    )
    .send_json(json!({}))
    .map_err(describe_error)?
    .into_json()
    .map_err(|e| format!("応答を読めません: {e}"))?;
    value["session_id"]
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| "会話を始められませんでした".into())
}

/// Field Agent に 1 つ頼み、返事を少しずつ `emit` に渡す（SSE）。
/// 道具（Field の操作）はサーバー側で実行され、その経過も届く。
/// `cancel` が立ったら、次の知らせを受けたところで読むのをやめる。
pub fn agent_stream(
    token: &str,
    tenant: &Tenant,
    session: &str,
    task: &str,
    files: &[AgentFile],
    inline: &[Value],
    cancel: &std::sync::atomic::AtomicBool,
    emit: impl Fn(AgentEvent),
) -> Result<(), String> {
    use std::io::BufRead;
    use std::sync::atomic::Ordering;

    // 止められた頼みは、サーバーへ送らない（送ると操作が実行されてしまう）。
    if cancel.load(Ordering::Relaxed) {
        return Ok(());
    }

    let response = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(15))
        // 操作の実行中は何も届かないことがあるので、1 回の待ちは長めにとる。
        .timeout_read(Duration::from_secs(150))
        .build()
        .post(&format!(
            "{AGENT_STREAM_BASE_URL}/v1/field/agent/sessions/{session}/execute"
        ))
        .set("Authorization", &format!("Bearer {token}"))
        .set("x-operator-id", &tenant.id)
        .set("x-platform-id", &tenant.platform_id)
        .set("Accept", "text/event-stream")
        .send_json(json!({
            "task": task,
            "page": "/mobile",
            "server_tools": true,
            "attachments": inline,
            "files": files,
            "allowed_jobs": [],
        }))
        .map_err(describe_error)?;

    let mut reader = std::io::BufReader::new(response.into_reader());
    let mut line = String::new();
    let mut data = String::new();
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Ok(());
        }
        line.clear();
        let read = reader
            .read_line(&mut line)
            .map_err(|e| format!("通信が切れました: {e}"))?;
        if read == 0 {
            return Ok(());
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if let Some(rest) = trimmed.strip_prefix("data:") {
            if !data.is_empty() {
                data.push('\n');
            }
            data.push_str(rest.strip_prefix(' ').unwrap_or(rest));
            continue;
        }
        if !trimmed.is_empty() || data.is_empty() {
            continue;
        }
        let event: Value = serde_json::from_str(&data).unwrap_or(Value::Null);
        data.clear();
        let kind = event["type"].as_str().unwrap_or_default();
        match kind {
            "say" | "assistant" | "ask" => {
                if let Some(text) = event["text"].as_str() {
                    emit(AgentEvent::Text {
                        kind: kind.to_owned(),
                        text: text.to_owned(),
                    });
                }
            }
            "tool_call_pending" => emit(AgentEvent::ToolStart {
                id: event["tool_id"].as_str().unwrap_or_default().to_owned(),
                label: tool_label(&event),
            }),
            "field_tool" => emit(AgentEvent::ToolDone {
                id: event["tool_id"].as_str().unwrap_or_default().to_owned(),
                label: tool_label(&event),
                ok: event["state"].as_str() != Some("error"),
            }),
            "attempt_completion" => {
                if let Some(result) = event["result"].as_str() {
                    emit(AgentEvent::Completion(result.to_owned()));
                }
            }
            "error" => {
                let reason = event["message"]
                    .as_str()
                    .or_else(|| event["error"].as_str())
                    .unwrap_or_default();
                emit(AgentEvent::Failed(if reason.is_empty() {
                    "Field Agent が途中で止まりました".into()
                } else {
                    format!("Field Agent が途中で止まりました（{reason}）")
                }));
                return Ok(());
            }
            "done" => return Ok(()),
            _ => {}
        }
    }
}

/// 操作の名前を、画面に出す言葉にする（Web 版の toolLabel と同じ考え方。ID は出さない）。
fn tool_label(event: &Value) -> String {
    let args = match &event["args"] {
        Value::String(text) => serde_json::from_str(text).unwrap_or(Value::Null),
        other => other.clone(),
    };
    let arg = |key: &str| args[key].as_str().unwrap_or_default().to_owned();
    match event["tool_name"].as_str().unwrap_or_default() {
        "field_search_operations" => format!("操作を探す：{}", arg("query")),
        "field_describe_operation" => "使い方を確認".into(),
        "field_read_attachment" => "添付ファイルを読む".into(),
        "field_upload_attachment" => "添付ファイルを送る".into(),
        "field_execute_operation" => {
            let operation = &event["operation"];
            let summary = operation["summary"].as_str().filter(|s| !s.is_empty());
            match summary {
                Some(summary) => summary.to_owned(),
                None => match operation["method"].as_str().unwrap_or("GET") {
                    "GET" => "データを読む".into(),
                    _ => "データを書き込む".into(),
                },
            }
        }
        "" => "操作".into(),
        other => other.replace('_', " "),
    }
}

/// Agent に渡すファイル。先に Field へ上げておき、その置き場所（id）で渡す。
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct AgentFile {
    pub id: String,
    pub name: String,
    pub content_type: String,
    pub size: u64,
}

/// 1 回で送れる大きさ。これより大きいファイルは、預け先の URL を受け取って直接上げる。
const RELAY_UPLOAD_BYTES: usize = 4_500_000;

/// Agent に渡すファイルを Field に上げ、置き場所の id を返す。
pub fn upload_attachment(
    token: &str,
    tenant: &Tenant,
    name: &str,
    content_type: &str,
    bytes: &[u8],
) -> Result<String, String> {
    let request = |method: &str, path: &str| {
        field_request(method, path, token, &tenant.id, &tenant.platform_id)
            .timeout(Duration::from_secs(120))
    };
    if bytes.len() <= RELAY_UPLOAD_BYTES {
        let response: Value = request("POST", "/v1/field/agent/attachments/upload")
            .query("name", name)
            .query("content_type", content_type)
            .set("Content-Type", "application/octet-stream")
            .send_bytes(bytes)
            .map_err(describe_error)?
            .into_json()
            .map_err(|e| e.to_string())?;
        return attachment_id(&response);
    }
    let created: Value = request("POST", "/v1/field/agent/attachments")
        .send_json(json!({ "name": name, "content_type": content_type, "size": bytes.len() }))
        .map_err(describe_error)?
        .into_json()
        .map_err(|e| e.to_string())?;
    let id = attachment_id(&created)?;
    let url = created["upload_url"]
        .as_str()
        .ok_or("ファイルの預け先が返ってきませんでした")?;
    ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(300))
        .build()
        .put(url)
        .set("content-type", content_type)
        .send_bytes(bytes)
        .map_err(|e| format!("ファイルを上げられませんでした: {e}"))?;
    request("POST", "/v1/field/agent/attachments/confirm")
        .send_json(json!({ "attachment_id": id }))
        .map_err(describe_error)?;
    Ok(id)
}

fn attachment_id(response: &Value) -> Result<String, String> {
    response["attachment_id"]
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| "ファイルの置き場所が返ってきませんでした".into())
}

#[cfg(test)]
mod sign_in_tests {
    use super::*;

    fn tokens() -> Value {
        json!({ "AuthenticationResult": { "AccessToken": "access", "RefreshToken": "refresh" } })
    }

    #[test]
    fn a_code_account_stops_for_the_code_then_signs_in_with_it() {
        let challenge = json!({
            "ChallengeName": "SOFTWARE_TOKEN_MFA",
            "Session": "session-1",
            "ChallengeParameters": { "USER_ID_FOR_SRP": "user-sub" },
        });
        let Ok(SignIn::NeedsCode(challenge)) = sign_in_from(challenge, "staff@example.com") else {
            panic!("確認コードの画面に進むはず");
        };
        assert_eq!(
            respond_body(&challenge, "123456"),
            json!({
                "ChallengeName": "SOFTWARE_TOKEN_MFA",
                "ClientId": COGNITO_CLIENT_ID,
                "Session": "session-1",
                "ChallengeResponses": { "USERNAME": "user-sub", "SOFTWARE_TOKEN_MFA_CODE": "123456" },
            })
        );
        // コードが通った応答は、パスワードだけのときと同じようにサインインを終える。
        let session = session_from(tokens()).unwrap();
        assert_eq!(session.access_token, "access");
        assert_eq!(session.refresh_token.as_deref(), Some("refresh"));
    }

    #[test]
    fn without_a_user_id_the_typed_name_is_sent_with_the_code() {
        let challenge = json!({ "ChallengeName": "SOFTWARE_TOKEN_MFA", "Session": "s" });
        let Ok(SignIn::NeedsCode(challenge)) = sign_in_from(challenge, "staff@example.com") else {
            panic!("確認コードの画面に進むはず");
        };
        assert_eq!(challenge.username, "staff@example.com");
    }

    #[test]
    fn a_password_only_account_signs_in_at_once() {
        assert!(matches!(sign_in_from(tokens(), "x"), Ok(SignIn::Done(_))));
    }

    #[test]
    fn a_wrong_code_stays_and_an_expired_one_starts_over() {
        let refused = |kind: &str| {
            Ok(CognitoFailure {
                kind: kind.into(),
                message: None,
            })
        };
        assert_eq!(
            code_failure(refused("CodeMismatchException")),
            CodeFailure {
                message: CODE_MISMATCH.into(),
                start_over: false
            }
        );
        for kind in ["NotAuthorizedException", "ExpiredCodeException"] {
            assert_eq!(
                code_failure(refused(kind)),
                CodeFailure {
                    message: CODE_EXPIRED.into(),
                    start_over: true
                }
            );
        }
        // 通信の失敗は、同じ画面のままもう一度送れる。
        assert!(!code_failure(Err("通信できません".into())).start_over);
    }

    #[test]
    fn only_digits_are_kept_from_the_code() {
        assert_eq!(code_digits(" 123 456 "), "123456");
        assert_eq!(code_digits("12345678"), "123456");
    }
}

#[cfg(test)]
mod demo_sign_in_tests {
    use super::*;

    #[test]
    fn the_demo_session_keeps_the_refresh_token_for_next_time() {
        let session = demo_session_from(json!({
            "AuthenticationResult": {
                "AccessToken": "access",
                "ExpiresIn": 3600,
                "IdToken": "id",
                "RefreshToken": "refresh",
                "TokenType": "Bearer",
            }
        }))
        .expect("a full demo session");

        assert_eq!(session.access_token, "access");
        assert_eq!(session.refresh_token.as_deref(), Some("refresh"));
    }

    #[test]
    fn a_broken_demo_session_says_the_demo_is_unavailable() {
        for value in [
            json!({}),
            json!({ "ChallengeName": "NEW_PASSWORD_REQUIRED" }),
        ] {
            assert_eq!(
                demo_session_from(value).err().as_deref(),
                Some(DEMO_UNAVAILABLE)
            );
        }
    }

    #[test]
    fn a_refusal_is_said_in_plain_words() {
        assert_eq!(demo_failure(429), DEMO_BUSY);
        assert_eq!(demo_failure(503), DEMO_UNAVAILABLE);
        assert_eq!(demo_failure(500), DEMO_UNAVAILABLE);
    }

    #[test]
    fn a_store_from_another_platform_keeps_its_platform() {
        assert_eq!(
            store_platform_id(
                &json!({ "id": DEMO_TENANT_ID, "platformId": "tn_01hjryxysgey07h5jz5wagqj0m" })
            ),
            "tn_01hjryxysgey07h5jz5wagqj0m"
        );
        assert_eq!(
            store_platform_id(&json!({ "id": "tn_store" })),
            CAFE_PLATFORM_ID
        );
        assert_eq!(
            store_platform_id(&json!({ "id": "tn_store", "platformId": "" })),
            CAFE_PLATFORM_ID
        );
        assert!(is_demo_tenant(DEMO_TENANT_ID));
        assert!(!is_demo_tenant("tn_store"));
    }
}

#[cfg(test)]
mod web_sign_in_tests {
    use super::*;

    fn request() -> WebSignIn {
        WebSignIn {
            url: String::new(),
            state: "state-1".into(),
            verifier: "verifier-1".into(),
        }
    }

    #[test]
    fn the_challenge_follows_rfc_7636() {
        assert_eq!(
            code_challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }

    #[test]
    fn google_goes_straight_to_google_and_passkey_shows_the_login_page() {
        let google = web_sign_in_url(WebMethod::Google, "challenge", "state");
        assert!(google.starts_with("https://auth-pool.n1.tachy.one/oauth2/authorize?"));
        assert!(google.contains("identity_provider=Google"));
        assert!(google.contains("prompt=select_account"));
        assert!(google.contains("redirect_uri=fieldcafe-staff%3A%2F%2Fauth%2Fcallback"));
        assert!(google.contains("scope=openid%20email%20profile%20aws.cognito.signin.user.admin"));
        assert!(google.contains("code_challenge_method=S256"));
        assert!(google.contains(&format!("client_id={COGNITO_CLIENT_ID}")));

        let passkey = web_sign_in_url(WebMethod::Passkey, "challenge", "state");
        assert!(passkey.contains("prompt=login"));
        assert!(!passkey.contains("identity_provider"));
    }

    #[test]
    fn each_start_uses_a_fresh_state_and_verifier() {
        let a = start_web_sign_in(WebMethod::Passkey).unwrap();
        let b = start_web_sign_in(WebMethod::Passkey).unwrap();
        assert_ne!(a.state, b.state);
        assert_ne!(a.verifier, b.verifier);
        assert!(
            a.url
                .contains(&format!("code_challenge={}", code_challenge(&a.verifier)))
        );
    }

    #[test]
    fn the_code_is_taken_only_from_the_matching_callback() {
        let ok = "fieldcafe-staff://auth/callback?code=abc%2D1&state=state-1";
        assert_eq!(code_from_callback(&request(), ok).unwrap(), "abc-1");
        for wrong in [
            "fieldcafe-staff://auth/callback?code=abc&state=other",
            "fieldcafe-staff://auth/callback?error=access_denied&state=state-1",
            "fieldcafe-staff://auth/callback?state=state-1",
            "other://auth/callback?code=abc&state=state-1",
        ] {
            assert_eq!(
                code_from_callback(&request(), wrong),
                Err(WEB_SIGN_IN_FAILED.into())
            );
        }
    }

    #[test]
    fn the_code_is_exchanged_with_the_verifier() {
        let request = request();
        let form = token_form(&request, "abc");
        assert!(form.contains(&("grant_type", "authorization_code")));
        assert!(form.contains(&("code_verifier", "verifier-1")));
        assert!(form.contains(&("redirect_uri", "fieldcafe-staff://auth/callback")));
        let session = session_from_token_response(json!({
            "access_token": "access",
            "refresh_token": "refresh",
            "id_token": "id",
        }))
        .unwrap();
        assert_eq!(session.access_token, "access");
        assert_eq!(session.refresh_token.as_deref(), Some("refresh"));
    }
}

/// 物理店舗ごとの登録割引。店舗未指定の注文は空の店舗キーで別管理。
pub fn counter_discounts(
    token: &str,
    tenant: &Tenant,
    store: &str,
    save: Option<&Value>,
) -> Result<Value, String> {
    if !store
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_')
    {
        return Err("店舗を選び直してください".into());
    }
    let path = format!("/v1/menu/discounts?store_id={store}");
    let request = cafe_request(
        if save.is_some() { "PUT" } else { "GET" },
        &path,
        token,
        Some(&tenant.id),
    );
    match save {
        Some(body) => request.send_json(body.clone()),
        None => request.call(),
    }
    .map_err(describe_error)?
    .into_json()
    .map_err(|_| "割引を読み取れませんでした".into())
}

#[cfg(test)]
mod amend_tests {
    use super::*;

    #[test]
    fn only_a_4xx_settles_that_the_amendment_was_refused() {
        let status = |code| ureq::Error::Status(code, ureq::Response::new(code, "x", "").unwrap());
        assert!(!outcome_is_uncertain(&status(409)));
        assert!(!outcome_is_uncertain(&status(400)));
        assert!(outcome_is_uncertain(&status(502)));
        // 成立したあとに応答だけ壊れることがある。断られたことにして送り直させない。
        let garbled = ureq::Response::new(200, "OK", "<html>").unwrap();
        assert!(settle(Ok(garbled)).unwrap().unwrap_err().uncertain);
        assert!(!settle(Err(status(409))).unwrap().unwrap_err().uncertain);
        assert_eq!(settle(Err(status(401))), Err(EXPIRED.into()));
    }
}
