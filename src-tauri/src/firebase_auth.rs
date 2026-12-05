//! Firestore uses Firebase ID tokens, never the Google Drive/datastore OAuth token.
use crate::{
    auth_identity::validate_firebase_identity, gdrive_auth, http_client, models::FirebaseTokens,
};
use serde::Deserialize;
use tauri::AppHandle;

// Firebase can move independently of the Google OAuth / Drive project.
// Keep the legacy variable only for builds that have not opted into migration.
pub const PROJECT_ID: &str = crate::firebase_config::project_id(
    option_env!("FIREBASE_PROJECT_ID"),
    option_env!("GOOGLE_CLOUD_PROJECT_ID"),
);
/// Firestore database id. Unset or empty keeps the project's `(default)`
/// database so existing builds and data are unchanged.
pub const DATABASE_ID: &str = match option_env!("FIRESTORE_DATABASE_ID") {
    Some(v) if !v.is_empty() => v,
    _ => "(default)",
};
const API_KEY: &str = match option_env!("FIREBASE_WEB_API_KEY") {
    Some(v) => v,
    None => "",
};

pub fn ensure_config() -> Result<(), String> {
    if PROJECT_ID.is_empty() || API_KEY.is_empty() {
        return Err("Firebase account security is not configured. Set FIREBASE_PROJECT_ID (or legacy GOOGLE_CLOUD_PROJECT_ID) and FIREBASE_WEB_API_KEY for this app's Firebase project before building.".into());
    }
    if !is_valid_database_id(DATABASE_ID) {
        return Err("FIRESTORE_DATABASE_ID is invalid. Use (default) or 4-63 lowercase letters, digits and hyphens, starting with a letter.".into());
    }
    Ok(())
}

/// Firestore database ids: `(default)`, or 4-63 chars of `[a-z0-9-]`,
/// starting with a letter and not ending with a hyphen.
pub fn is_valid_database_id(id: &str) -> bool {
    if id == "(default)" {
        return true;
    }
    let bytes = id.as_bytes();
    (4..=63).contains(&bytes.len())
        && bytes[0].is_ascii_lowercase()
        && bytes[bytes.len() - 1] != b'-'
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

/// `": CODE : detail"` from a Google Identity Toolkit / Secure Token error
/// body, or empty. Only the server's `error.message` is used (never request
/// data or tokens), capped so a long message cannot flood the UI.
fn firebase_error_detail(body: &str) -> String {
    let message = serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|v| v["error"]["message"].as_str().map(str::to_owned))
        .unwrap_or_default();
    let message: String = message
        .chars()
        .filter(|c| !c.is_control())
        .take(300)
        .collect();
    if message.trim().is_empty() {
        String::new()
    } else {
        format!(": {}", message.trim())
    }
}

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

/// Google credential handed to Firebase `signInWithIdp`. Prefer the ID token:
/// the desktop OAuth client lives in a different Google Cloud project than the
/// Firebase project, and Firebase rejects access tokens from such clients with
/// `INVALID_IDP_RESPONSE: access_token audience is not for this project`.
fn idp_post_body(access_token: &str, id_token: Option<&str>) -> String {
    match id_token.filter(|t| !t.is_empty()) {
        Some(id_token) => format!("id_token={}&providerId=google.com", urlencoding::encode(id_token)),
        None => format!("access_token={}&providerId=google.com", urlencoding::encode(access_token)),
    }
}

pub fn exchange_google_token(
    google_token: &str,
    google_id_token: Option<&str>,
    google_id: &str,
) -> Result<FirebaseTokens, String> {
    ensure_config()?;
    let body = serde_json::json!({
        "postBody": idp_post_body(google_token, google_id_token),
        "requestUri": "http://localhost", "returnSecureToken": true,
    });
    let url = format!(
        "https://identitytoolkit.googleapis.com/v1/accounts:signInWithIdp?key={}",
        urlencoding::encode(API_KEY)
    );
    let response = http_client::make_agent()
        .post(&url)
        .content_type("application/json")
        .send(body.to_string().as_bytes())
        .map_err(|_| "Firebase sign-in could not connect; existing credentials were retained")?;
    let status = response.status().as_u16();
    if status != 200 {
        let body = response.into_body().read_to_string().unwrap_or_default();
        return Err(format!(
            "Firebase sign-in failed (HTTP {status}{}). {}",
            firebase_error_detail(&body),
            if google_id_token.is_some() {
                "Check Google provider and project configuration."
            } else {
                "Reconnect Google to sign in again."
            }
        ));
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Response {
        id_token: String,
        refresh_token: String,
        expires_in: String,
        local_id: String,
    }
    let bytes = response
        .into_body()
        .read_to_string()
        .map_err(|_| "Cannot read Firebase sign-in response")?;
    let data: Response =
        serde_json::from_str(&bytes).map_err(|_| "Invalid Firebase sign-in response")?;
    validate_firebase_identity(&data.id_token, PROJECT_ID, &data.local_id, google_id)?;
    Ok(FirebaseTokens {
        id_token: data.id_token,
        refresh_token: data.refresh_token,
        uid: data.local_id,
        expires_at: now()
            + data
                .expires_in
                .parse::<u64>()
                .map_err(|_| "Invalid Firebase expiry")?,
        project_id: PROJECT_ID.into(),
    })
}

pub fn get_id_token(app: &AppHandle, force_refresh: bool) -> Result<String, String> {
    ensure_config()?;
    let _lock = gdrive_auth::TOKEN_LOCK
        .lock()
        .map_err(|_| "Credential refresh unavailable")?;
    let mut session = gdrive_auth::load_tokens(app)?.ok_or("Not authenticated")?;
    if session.user_id.is_empty() {
        return Err("Reconnect Google to verify your account identity".into());
    }
    if let Some(firebase) = session.firebase.as_ref() {
        if firebase.project_id != PROJECT_ID {
            return Err(
                "Stored Firebase session belongs to a different project. Reconnect Google.".into(),
            );
        }
        validate_firebase_identity(
            &firebase.id_token,
            PROJECT_ID,
            &firebase.uid,
            &session.user_id,
        )?;
        if !force_refresh && firebase.expires_at > now() + 60 {
            return Ok(firebase.id_token.clone());
        }
        #[derive(Deserialize)]
        struct Refresh {
            id_token: String,
            refresh_token: String,
            expires_in: String,
            user_id: String,
        }
        let url = format!(
            "https://securetoken.googleapis.com/v1/token?key={}",
            urlencoding::encode(API_KEY)
        );
        let form = format!(
            "grant_type=refresh_token&refresh_token={}",
            urlencoding::encode(&firebase.refresh_token)
        );
        let (status, body) = http_client::post_form_unauthenticated(&url, &form)?;
        if status != 200 {
            return Err(format!("Firebase session refresh failed (HTTP {status}{}). Reconnect Google if the session was revoked.", firebase_error_detail(&body)));
        }
        let data: Refresh =
            serde_json::from_str(&body).map_err(|_| "Invalid Firebase refresh response")?;
        if data.user_id != firebase.uid {
            return Err("Firebase account changed during refresh".into());
        }
        validate_firebase_identity(&data.id_token, PROJECT_ID, &firebase.uid, &session.user_id)?;
        session.firebase = Some(FirebaseTokens {
            id_token: data.id_token,
            refresh_token: data.refresh_token,
            expires_at: now()
                + data
                    .expires_in
                    .parse::<u64>()
                    .map_err(|_| "Invalid Firebase expiry")?,
            uid: data.user_id,
            project_id: PROJECT_ID.into(),
        });
    } else {
        // Lazy upgrade: retain the existing Google ID namespace and Drive links.
        let token = gdrive_auth::get_access_token_locked(app)?;
        session = gdrive_auth::load_tokens(app)?.ok_or("Not authenticated")?;
        // No ID token is kept after sign-in; if Firebase refuses the access
        // token the error asks the user to reconnect Google.
        session.firebase = Some(exchange_google_token(&token, None, &session.user_id)?);
    }
    gdrive_auth::save_tokens(app, &session)?;
    Ok(session.firebase.ok_or("Missing Firebase session")?.id_token)
}

#[cfg(test)]
mod database_id_tests {
    use super::is_valid_database_id;

    #[test]
    fn accepts_default_and_named_ids() {
        assert!(is_valid_database_id("(default)"));
        assert!(is_valid_database_id("savegame"));
        assert!(is_valid_database_id("save-game-2"));
    }

    #[test]
    fn rejects_malformed_ids() {
        for id in ["", "abc", "Savegame", "1save", "save-", "save/game", "save game", "(other)"] {
            assert!(!is_valid_database_id(id), "{id} should be rejected");
        }
        assert!(!is_valid_database_id(&"a".repeat(64)));
    }
}

#[cfg(test)]
mod error_detail_tests {
    use super::firebase_error_detail;

    #[test]
    fn extracts_identity_toolkit_message() {
        let body = r#"{"error":{"code":400,"message":"INVALID_IDP_RESPONSE : audience not allowed","status":"INVALID_ARGUMENT"}}"#;
        assert_eq!(firebase_error_detail(body), ": INVALID_IDP_RESPONSE : audience not allowed");
    }

    #[test]
    fn ignores_unparseable_or_empty_bodies() {
        assert_eq!(firebase_error_detail(""), "");
        assert_eq!(firebase_error_detail("<html>bad gateway</html>"), "");
        assert_eq!(firebase_error_detail(r#"{"error":{}}"#), "");
    }

    #[test]
    fn caps_long_messages() {
        let body = format!(r#"{{"error":{{"message":"{}"}}}}"#, "x".repeat(1000));
        assert_eq!(firebase_error_detail(&body).len(), 302);
    }
}

#[cfg(test)]
mod idp_body_tests {
    use super::idp_post_body;

    #[test]
    fn prefers_id_token() {
        assert_eq!(idp_post_body("ya29.a", Some("eyJ.b")), "id_token=eyJ.b&providerId=google.com");
    }

    #[test]
    fn falls_back_to_access_token() {
        assert_eq!(idp_post_body("ya29.a", None), "access_token=ya29.a&providerId=google.com");
        assert_eq!(idp_post_body("ya29.a", Some("")), "access_token=ya29.a&providerId=google.com");
    }
}
