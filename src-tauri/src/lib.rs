mod admin;
mod devices;
mod drive_mgmt;
mod firestore;
mod firebase_auth;
mod firebase_config;
mod firestore_http;
mod auth_identity;
mod secret_store;
mod session;
mod gdrive;
mod gdrive_auth;
mod game_operations;
mod launch_shortcut;
mod safe_files;
mod sync_policy;
mod http_client;
mod models;
mod power;
mod settings;
mod sync;
mod sync_v2;
mod save_transaction;
mod cross_device;
mod drive_gc;
mod drive_transfer;
pub mod sync_progress;
mod tray;
mod watcher;

use std::sync::{Arc, Mutex};

use tauri::Manager;

use models::{
    AddGamePayload, AdminConfig, AppSettings, AuthStatus, CloudStatus, DashboardData, DeviceInfo,
    DriveFileFlatItem, DriveFileItem, DriveVersionBackup, GoogleUserInfo, OAuthCredentials,
    PathValidation, SaveInfo, SaveTokensPayload, SyncResult, SyncStructureDiff, UpdateGamePayload,
    UserProfile, UserRole,
};

/// Delay before the startup cloud check so it does not compete with sign-in and boot.
const STARTUP_CHECK_DELAY_SECS: u64 = 20;

#[tauri::command]
fn load_dashboard(app: tauri::AppHandle) -> Result<DashboardData, String> {
    let _session = session::current(&app)?;
    // Keep playtime aligned across devices (local vs Firestore) before serving UI data.
    if let Err(e) = settings::reconcile_playtime_with_firestore(&app) {
        eprintln!("[firestore] load_dashboard reconcile_playtime_with_firestore failed: {e}");
    }

    // Pull the latest cloud snapshot before reading local state so startup and manual
    // refresh both see the current library/settings on this device.
    if let Err(e) = settings::fetch_all_from_firestore(&app) {
        eprintln!("[firestore] load_dashboard fetch_all_from_firestore failed: {e}");
    }

    let mut state = settings::load_state(&app)?;
    // Merge device-specific path_overrides into save_paths (transient — not persisted).
    settings::apply_path_overrides(&mut state.games, &state.settings);
    // Populate last_local_modified dynamically by scanning all local save folders.
    for game in state.games.iter_mut() {
        let effectives = settings::effective_save_paths(game, &state.settings);
        let mut max_modified: Option<String> = None;
        for effective in &effectives {
            if let Some(ref save_path) = effective {
                let expanded = settings::expand_env_vars(save_path);
                if let Some(ts) = sync::scan_last_modified(std::path::Path::new(&expanded)) {
                    match &max_modified {
                        None => max_modified = Some(ts),
                        Some(current) if ts > *current => max_modified = Some(ts),
                        _ => {}
                    }
                }
            }
        }
        game.last_local_modified = max_modified;
    }
    Ok(DashboardData { games: state.games })
}

#[tauri::command]
fn add_manual_game(
    app: tauri::AppHandle,
    payload: AddGamePayload,
) -> Result<DashboardData, String> {
    let _session = session::current(&app)?;
    let _operation = game_operations::acquire_exclusive()?;
    settings::add_manual_game(&app, payload)?;
    let mut state = settings::load_state(&app)?;
    settings::apply_path_overrides(&mut state.games, &state.settings);
    Ok(DashboardData { games: state.games })
}

#[tauri::command]
fn update_game(
    app: tauri::AppHandle,
    payload: UpdateGamePayload,
) -> Result<DashboardData, String> {
    let _session = session::current(&app)?;
    let _operation = game_operations::acquire(&payload.game.id)?;
    // Capture old game state before updating so we can diff.
    let old_game = settings::load_state(&app)
        .ok()
        .and_then(|s| s.games.into_iter().find(|g| g.id == payload.game.id));

    let old_track_changes = old_game.map(|g| g.track_changes).unwrap_or(false);

    let new_track_changes = payload.game.track_changes;
    let game_id = payload.game.id.clone();

    settings::upsert_game(&app, payload.game)?;

    // If track_changes toggled, start or stop the watcher immediately for this session.
    if new_track_changes != old_track_changes {
        if let Err(e) = watcher::handle_track_changes_toggle(&app, &game_id, new_track_changes) {
            eprintln!("[watcher] handle_track_changes_toggle failed in update_game: {e}");
        }
    }

    // Changing a selection only changes future sync. Cloud deletion is an
    // explicit action through clean_excluded_drive_files.

    let mut state = settings::load_state(&app)?;
    settings::apply_path_overrides(&mut state.games, &state.settings);
    Ok(DashboardData { games: state.games })
}

#[tauri::command]
fn remove_game(app: tauri::AppHandle, game_id: String) -> Result<DashboardData, String> {
    let _session = session::current(&app)?;
    let _operation = game_operations::acquire(&game_id)?;
    // Capture the Drive folder ID before removing from local state.
    let drive_folder_id = settings::load_state(&app)
        .ok()
        .and_then(|s| s.games.into_iter().find(|g| g.id == game_id))
        .and_then(|g| g.gdrive_folder_id);

    cross_device::reset_local_baseline(&app, &game_id)?;
    settings::remove_game(&app, &game_id)?;

    // Delete the game's Drive folder (and all saves inside it) in the background.
    if let Some(folder_id) = drive_folder_id {
        let app_clone = app.clone();
        std::thread::spawn(move || {
            let _operation = _operation;
            match gdrive::delete_drive_file(&app_clone, &folder_id) {
                Ok(_) => println!("[gdrive] Deleted Drive folder for removed game: {folder_id}"),
                Err(e) => eprintln!("[gdrive] Failed to delete Drive folder {folder_id}: {e}"),
            }
        });
    }

    let mut state = settings::load_state(&app)?;
    settings::apply_path_overrides(&mut state.games, &state.settings);
    Ok(DashboardData { games: state.games })
}

#[tauri::command]
fn clear_all_drive_data(app: tauri::AppHandle) -> Result<DashboardData, String> {
    let _session = session::current(&app)?;
    let _operation = game_operations::acquire_exclusive()?;
    // Delete the entire game-processing-sync root folder on Drive.
    let root_folder_id = gdrive::ensure_root_folder(&app)?;
    gdrive::delete_drive_file(&app, &root_folder_id)?;

    // Clear all cloud metadata from every game in local state.
    let mut state = settings::load_state(&app)?;

    // Also delete all Firestore game documents so the cloud slate is fully clean.
    if let Some(user_id) = crate::gdrive_auth::get_current_user_id(&app) {
        for game in &state.games {
            if let Err(e) = firestore::delete_game(&app, &user_id, &game.id) {
                eprintln!("[firestore] clear_all_drive_data: delete game '{}' failed: {e}", game.id);
            }
            firestore::delete_sync_meta(&app, &user_id, &game.id)?;
            cross_device::reset_local_baseline(&app, &game.id)?;
        }
    }

    for game in state.games.iter_mut() {
        game.gdrive_folder_id = None;
        game.total_play_time_seconds = 0;
        game.cloud_storage_bytes = None;
        game.last_cloud_modified = None;
    }
    state.last_cloud_library_modified = None;
    settings::save_state(&app, &state)?;

    println!("[gdrive] Cleared all Drive data for current account");
    settings::apply_path_overrides(&mut state.games, &state.settings);
    Ok(DashboardData { games: state.games })
}

#[tauri::command]
async fn check_auth_status(app: tauri::AppHandle) -> Result<AuthStatus, String> {
    tokio::task::spawn_blocking(move || gdrive_auth::check_auth_status(&app))
        .await
        .map_err(|e| e.to_string())?
}

/// Receive tokens from the frontend after tauri-plugin-google-auth sign-in.
#[tauri::command]
async fn save_auth_tokens(
    app: tauri::AppHandle,
    payload: SaveTokensPayload,
) -> Result<AuthStatus, String> {
    tokio::task::spawn_blocking(move || save_auth_tokens_inner(app,payload))
        .await.map_err(|e|e.to_string())?
}

fn save_auth_tokens_inner(app:tauri::AppHandle,payload:SaveTokensPayload)->Result<AuthStatus,String> {
    let _operation = game_operations::acquire_exclusive()?;
    let account_change = session::change()?;
    watcher::ensure_no_active_sessions(&app)?;
    let status = match gdrive_auth::save_tokens_from_plugin(&app, payload) {
        Ok(status)=>status,
        Err(error)=> {
            session::advance();
            watcher::reset_for_account(&app);
            let user_id=gdrive_auth::get_current_user_id(&app);
            let actual=AuthStatus {authenticated:user_id.is_some(),user_id,role:UserRole::User};
            drop(account_change); drop(_operation);
            let _=tauri::Emitter::emit(&app,"auth-status-changed",actual);
            return Err(error);
        }
    };
    session::advance();
    watcher::reset_for_account(&app);
    drop(account_change);
    drop(_operation);
    let _ = tauri::Emitter::emit(&app,"auth-status-changed",&status);
    let expected=session::capture(&app).ok_or("Account session unavailable")?;

    // After every login: restore library + settings from Firestore (with Drive migration
    // fallback), then sync all save files.
    let app_clone = app.clone();
    std::thread::spawn(move || {
        let Ok(_session)=session::lease(&app_clone,&expected) else {return};
        let mut library_changed = false;
        // Create/update the profile after releasing the account-change write gate.
        if let Ok(info)=gdrive_auth::get_google_user_info(&app_clone) {
            if let Some(user_id)=gdrive_auth::get_current_user_id(&app_clone) {
                let _=firestore::ensure_current_user_profile(&app_clone,&user_id,&info);
            }
        }
        let refreshed=AuthStatus {authenticated:true,user_id:gdrive_auth::get_current_user_id(&app_clone),role:firestore::current_user_role(&app_clone)};
        let _=tauri::Emitter::emit(&app_clone,"auth-status-changed",refreshed);

        match settings::fetch_all_from_firestore(&app_clone) {
            Ok(true) => {
                println!("[firestore] Post-login: library + settings restored");
                library_changed = true;
                let _ = tauri::Emitter::emit(&app_clone, "library-restored", ());
            }
            Ok(false) => println!("[firestore] Post-login: no data in Firestore yet"),
            Err(e) => eprintln!("[firestore] Post-login restore failed: {e}"),
        }

        // Register / update device record after successful login.
        devices::register_current_device(&app_clone);

        // Restore device-local path overrides from Firestore (disaster recovery)
        // or push existing local overrides up for the first time (migration).
        if let Err(e) = settings::load_and_merge_device_paths(&app_clone) {
            eprintln!("[firestore] Post-login: load_and_merge_device_paths failed: {e}");
        }

        // Restore device-local exe-path overrides from Firestore (disaster recovery).
        if let Err(e) = settings::load_and_merge_device_exe_paths(&app_clone) {
            eprintln!("[firestore] Post-login: load_and_merge_device_exe_paths failed: {e}");
        }

        // Sync all game saves from Drive (picks up cloud-side changes).
        match sync::sync_all_games(&app_clone) {
            Ok(results) => {
                let downloaded: u32 = results.iter().map(|r| r.downloaded).sum();
                let uploaded: u32 = results.iter().map(|r| r.uploaded).sum();
                println!(
                    "[sync] Post-login sync done — {} games, {} downloaded, {} uploaded",
                    results.len(),
                    downloaded,
                    uploaded
                );
                let _ = tauri::Emitter::emit(&app_clone, "post-login-sync-completed", ());
            }
            Err(e) => {
                eprintln!("[sync] Post-login sync_all_games failed: {e}");
                let _ = tauri::Emitter::emit(&app_clone, "post-login-sync-completed", ());
            }
        }

        watcher::refresh_watchers(&app_clone);
        let _ = library_changed; // suppress unused warning when library was already up-to-date
    });

    Ok(status)
}

/// Return OAuth client credentials so the frontend can pass them to the plugin.
#[tauri::command]
fn get_oauth_credentials() -> Result<OAuthCredentials, String> {
    firebase_auth::ensure_config()?;
    let client_id = gdrive_auth::get_client_id()?;
    let client_secret = gdrive_auth::get_client_secret();
    Ok(OAuthCredentials {
        client_id,
        client_secret,
    })
}

#[tauri::command]
fn logout(app: tauri::AppHandle) -> Result<AuthStatus, String> {
    let _operation = game_operations::acquire_exclusive()?;
    let _account_change=session::change()?;
    watcher::ensure_no_active_sessions(&app)?;
    let result=gdrive_auth::logout(&app);
    session::advance();
    watcher::reset_for_account(&app);
    if result.is_err() {
        let user_id=gdrive_auth::get_current_user_id(&app);
        let actual=AuthStatus {authenticated:user_id.is_some(),user_id,role:UserRole::User};
        let _=tauri::Emitter::emit(&app,"auth-status-changed",actual);
    }
    result
}

#[tauri::command]
fn get_google_user_info(app: tauri::AppHandle) -> Result<GoogleUserInfo, String> {
    gdrive_auth::get_google_user_info(&app)
}

#[tauri::command]
fn get_admin_config(app: tauri::AppHandle) -> Result<AdminConfig, String> {
    admin::get_admin_config_cmd(&app)
}

#[tauri::command]
fn update_admin_config(app: tauri::AppHandle, config: AdminConfig) -> Result<AdminConfig, String> {
    admin::update_admin_config_cmd(&app, config)
}

#[tauri::command]
fn list_users(app: tauri::AppHandle) -> Result<Vec<UserProfile>, String> {
    admin::list_users_cmd(&app)
}

#[tauri::command]
fn update_user_role(
    app: tauri::AppHandle,
    user_id: String,
    role: UserRole,
) -> Result<Vec<UserProfile>, String> {
    admin::update_user_role_cmd(&app, user_id, role)
}

// ── Settings commands ─────────────────────────────────────

#[tauri::command]
fn get_settings(app: tauri::AppHandle) -> Result<AppSettings, String> {
    let _session = session::current(&app)?;
    settings::get_settings(&app)
}

#[tauri::command]
fn update_settings(app: tauri::AppHandle, settings: AppSettings) -> Result<AppSettings, String> {
    let _session = session::current(&app)?;
    let _operation = game_operations::acquire_exclusive()?;
    settings::update_settings(&app, settings)
}

// ── Path validation commands ──────────────────────────────

#[tauri::command]
fn expand_save_path(path: String) -> String {
    settings::expand_env_vars(&path)
}

/// Replace absolute path prefixes with portable env-var tokens (e.g. `%PROGRAMFILES%\...`).
/// Mirrors the server-side `contract_env_vars` used on save, so the frontend can show
/// the portable form immediately after a file-picker selection.
#[tauri::command]
fn contract_path(path: String) -> String {
    settings::contract_path(&path)
}

#[tauri::command]
fn validate_save_paths(app: tauri::AppHandle) -> Result<Vec<PathValidation>, String> {
    let _session = session::current(&app)?;
    settings::validate_save_paths(&app)
}

#[tauri::command]
fn get_browse_default_path(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let _session = session::current(&app)?;
    settings::get_browse_default_path(&app)
}

// ── Save info commands ─────────────────────────────────────

#[tauri::command]
fn get_save_info(app: tauri::AppHandle, game_id: String) -> Result<SaveInfo, String> {
    let _session = session::current(&app)?;
    sync::get_save_info(&app, &game_id)
}

// ── Sync commands ─────────────────────────────────────────

/// Validate a game logo (file ≤ 2 MB; URL download ≤ 2 MB), upload it to the
/// game's Google Drive folder as `logo.<ext>`, and return the hosted preview URL.
#[tauri::command]
async fn upload_game_logo(
    app: tauri::AppHandle,
    game_id: String,
    logo_source: String,
) -> Result<String, String> {
    session::spawn_blocking(app.clone(), move || gdrive::upload_game_logo(&app, &game_id, &logo_source))
        .await
        .map_err(|e| format!("Logo upload task failed: {e}"))?
}

/// Return the byte size of a local file path. Used by the frontend to validate
/// thumbnail image size before upload.
#[tauri::command]
fn get_file_size(path: String) -> Result<u64, String> {
    std::fs::metadata(&path)
        .map(|m| m.len())
        .map_err(|e| format!("Could not read file metadata: {e}"))
}

/// Download a Drive logo by thumbnail identifier and return it as a base64 data URL.
/// Accepts `drive-file:{fileId}` (current) and legacy `gdrive-img://` format.
#[tauri::command]
async fn get_logo_data_url(
    app: tauri::AppHandle,
    thumbnail: String,
) -> Result<String, String> {
    session::spawn_blocking(app.clone(), move || {
        let file_id = if let Some(id) = thumbnail.strip_prefix("drive-file:") {
            id.to_string()
        } else if let Some(id) = thumbnail.strip_prefix("gdrive-img://localhost/") {
            id.to_string()
        } else if let Some(id) = thumbnail.strip_prefix("gdrive-img://") {
            id.to_string()
        } else {
            return Err(format!("Not a Drive thumbnail: {thumbnail}"));
        };

        let (bytes, content_type) = gdrive::download_logo_by_file_id(&app, &file_id)?;
        use base64::Engine;
        let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
        Ok(format!("data:{content_type};base64,{b64}"))
    })
    .await
    .map_err(|e| format!("Logo fetch task failed: {e}"))?
}

// ── Drive file management commands ────────────────────────

#[tauri::command]
async fn list_game_drive_files_flat(
    app: tauri::AppHandle,
    game_id: String,
) -> Result<Vec<DriveFileFlatItem>, String> {
    session::spawn_blocking(app.clone(), move || drive_mgmt::list_game_drive_files_flat(&app, &game_id))
        .await
        .map_err(|e| format!("List flat drive files task failed: {e}"))?
}

#[tauri::command]
async fn list_game_drive_files(
    app: tauri::AppHandle,
    game_id: String,
    folder_id: Option<String>,
) -> Result<Vec<DriveFileItem>, String> {
    session::spawn_blocking(app.clone(), move || {
        drive_mgmt::list_game_drive_files(&app, &game_id, folder_id.as_deref())
    })
    .await
    .map_err(|e| format!("List drive files task failed: {e}"))?
}

#[tauri::command]
async fn rename_game_drive_file(
    app: tauri::AppHandle,
    game_id: String,
    file_id: String,
    old_name: String,
    new_name: String,
    is_folder: bool,
) -> Result<(), String> {
    session::spawn_blocking(app.clone(), move || {
        drive_mgmt::rename_game_drive_file(&app, &game_id, &file_id, &old_name, &new_name, is_folder)
    })
    .await
    .map_err(|e| format!("Rename task failed: {e}"))?
}

#[tauri::command]
async fn move_game_drive_file(
    app: tauri::AppHandle,
    game_id: String,
    file_id: String,
    file_name: String,
    new_parent_id: String,
    old_parent_id: String,
) -> Result<(), String> {
    session::spawn_blocking(app.clone(), move || {
        drive_mgmt::move_game_drive_file(
            &app,
            &game_id,
            &file_id,
            &file_name,
            &new_parent_id,
            &old_parent_id,
        )
    })
    .await
    .map_err(|e| format!("Move task failed: {e}"))?
}

#[tauri::command]
async fn delete_game_drive_file(
    app: tauri::AppHandle,
    game_id: String,
    file_id: String,
    file_name: String,
    is_folder: bool,
) -> Result<(), String> {
    session::spawn_blocking(app.clone(), move || {
        drive_mgmt::delete_game_drive_file(&app, &game_id, &file_id, &file_name, is_folder)
    })
    .await
    .map_err(|e| format!("Delete task failed: {e}"))?
}

#[tauri::command]
async fn create_version_backup(
    app: tauri::AppHandle,
    game_id: String,
    label: Option<String>,
) -> Result<DriveVersionBackup, String> {
    session::spawn_blocking(app.clone(), move || drive_mgmt::create_version_backup(&app, &game_id, label))
        .await
        .map_err(|e| format!("Create backup task failed: {e}"))?
}

#[tauri::command]
async fn list_version_backups(
    app: tauri::AppHandle,
    game_id: String,
) -> Result<Vec<DriveVersionBackup>, String> {
    session::spawn_blocking(app.clone(), move || drive_mgmt::list_version_backups(&app, &game_id))
        .await
        .map_err(|e| format!("List backups task failed: {e}"))?
}

#[tauri::command]
async fn restore_version_backup(
    app: tauri::AppHandle,
    game_id: String,
    backup_folder_id: String,
) -> Result<SyncResult, String> {
    session::spawn_blocking(app.clone(), move || {
        drive_mgmt::restore_version_backup(&app, &game_id, &backup_folder_id)
    })
    .await
    .map_err(|e| format!("Restore backup task failed: {e}"))?
}

#[tauri::command]
async fn delete_version_backup(
    app: tauri::AppHandle,
    game_id: String,
    backup_folder_id: String,
) -> Result<(), String> {
    session::spawn_blocking(app.clone(), move || {
        drive_mgmt::delete_version_backup(&app, &game_id, &backup_folder_id)
    })
    .await
    .map_err(|e| format!("Delete backup task failed: {e}"))?
}

#[tauri::command]
async fn sync_game(app: tauri::AppHandle, game_id: String) -> Result<SyncResult, String> {
    session::spawn_blocking(app.clone(), move || sync::sync_game(&app, &game_id))
        .await
        .map_err(|e| format!("Sync task failed: {e}"))?
}

/// Cloud state per game from the startup check (and later syncs) in this app run.
#[tauri::command]
fn get_cloud_statuses() -> Vec<CloudStatus> {
    sync::cloud_statuses()
}

#[tauri::command]
async fn sync_all_games(app: tauri::AppHandle) -> Result<Vec<SyncResult>, String> {
    session::spawn_blocking(app.clone(), move || sync::sync_all_games(&app))
        .await
        .map_err(|e| format!("Sync all task failed: {e}"))?
}

#[tauri::command]
async fn check_sync_structure_diff(
    app: tauri::AppHandle,
    game_id: String,
) -> Result<SyncStructureDiff, String> {
    session::spawn_blocking(app.clone(), move || sync::check_sync_structure_diff(&app, &game_id))
        .await
        .map_err(|e| format!("Diff check task failed: {e}"))?
}

#[tauri::command]
async fn restore_from_cloud(
    app: tauri::AppHandle,
    game_id: String,
) -> Result<SyncResult, String> {
    session::spawn_blocking(app.clone(), move || sync::restore_from_cloud(&app, &game_id))
        .await
        .map_err(|e| format!("Restore task failed: {e}"))?
}

#[tauri::command]
async fn push_to_cloud(
    app: tauri::AppHandle,
    game_id: String,
) -> Result<SyncResult, String> {
    session::spawn_blocking(app.clone(), move || sync::push_to_cloud(&app, &game_id))
        .await
        .map_err(|e| format!("Push task failed: {e}"))?
}

#[tauri::command]
async fn clean_excluded_drive_files(
    app: tauri::AppHandle,
    game_id: String,
) -> Result<DashboardData, String> {
    session::spawn_blocking(app.clone(), move || {
        sync::clean_not_included_from_cloud_all_paths(&app, &game_id)?;
        let mut state = settings::load_state(&app)?;
        settings::apply_path_overrides(&mut state.games, &state.settings);
        Ok(DashboardData { games: state.games })
    })
    .await
    .map_err(|e| format!("Clean excluded task failed: {e}"))?
}

#[tauri::command]
async fn cleanup_drive_history(
    app: tauri::AppHandle,
    game_id: String,
) -> Result<models::DriveCleanupReport, String> {
    session::spawn_blocking(app.clone(), move || sync::cleanup_drive_history(&app, &game_id))
        .await
        .map_err(|e| format!("Cleanup task failed: {e}"))?
}

// ── Launcher command ──────────────────────────────────────

#[tauri::command]
fn launch_game(app: tauri::AppHandle, game_id: String) -> Result<(), String> {
    let _session = session::current(&app)?;
    let _operation = game_operations::acquire(&game_id)?;
    launch_game_locked(&app, &game_id)
}

fn launch_game_locked(app: &tauri::AppHandle, game_id: &str) -> Result<(), String> {
    watcher::ensure_game_stopped(app, game_id)?;
    use tauri_plugin_opener::OpenerExt;

    let state = settings::load_state(&app)?;
    let game = settings::find_game(&state, &game_id)?;

    let raw_path = game
        .exe_path
        .as_deref()
        .ok_or_else(|| "No executable path configured for this game.".to_string())?;

    let full_path = settings::expand_env_vars(raw_path);

    println!("[launcher] Launching '{}' at: {}", game.name, full_path);

    app.opener()
        .open_path(&full_path, None::<&str>)
        .map_err(|e| format!("Failed to launch game: {e}"))?;

    // Arm the process watcher if this game has tracking enabled and an exe_name.
    // The watcher is armed here (on Play) rather than at startup for games with a
    // valid local exe_path, so we don't poll unnecessarily on other devices.
    if game.track_changes {
        if let Some(exe) = &game.exe_name {
            if !exe.is_empty() {
                watcher::arm_on_launch(app, game_id, exe);
            }
        }
    }

    Ok(())
}

/// Hold the same gate from preparation through launch. No force-restore here.
#[tauri::command]
async fn sync_and_launch_game(app: tauri::AppHandle, game_id: String) -> Result<(), String> {
    session::spawn_blocking(app.clone(), move || {
        let _operation = game_operations::acquire(&game_id)?;
        let state = settings::load_state(&app)?;
        let game = settings::find_game(&state, &game_id)?;
        if game.gdrive_folder_id.is_some() {
            sync::sync_game_locked(&app, &game_id)?;
        }
        launch_game_locked(&app, &game_id)
    }).await.map_err(|e| e.to_string())?
}

// ── Play shortcut commands ────────────────────────────────

/// `syncsave://launch/<gameId>` for this game, for Steam/Playnite or a custom shortcut.
#[tauri::command]
fn get_launch_shortcut_url(game_id: String) -> String {
    launch_shortcut::launch_url(&game_id)
}

/// Write a Desktop `.url` shortcut that syncs saves and then starts the game.
#[tauri::command]
fn create_desktop_shortcut(app: tauri::AppHandle, game_id: String) -> Result<String, String> {
    let _session = session::current(&app)?;
    launch_shortcut::create_desktop_shortcut(&app, &game_id)
}

#[tauri::command]
fn get_launch_target(
    app: tauri::AppHandle,
    game_id: String,
) -> Result<launch_shortcut::LaunchTarget, String> {
    let _session = session::current(&app)?;
    launch_shortcut::launch_target(&app, &game_id)
}

/// Show the dashboard from the launcher window, optionally on a route.
#[tauri::command]
fn show_dashboard(app: tauri::AppHandle, route: Option<String>) -> Result<(), String> {
    launch_shortcut::show_main(&app, route.as_deref())
}

// ── Watcher commands ──────────────────────────────────────

#[tauri::command]
fn toggle_track_changes(
    app: tauri::AppHandle,
    game_id: String,
    enabled: bool,
) -> Result<DashboardData, String> {
    let _session = session::current(&app)?;
    let _operation = game_operations::acquire(&game_id)?;
    // Update the game entry first
    let mut state = settings::update_game_field(&app, &game_id, |g| {
        g.track_changes = enabled;
    })?;

    // Start or stop the watcher
    watcher::handle_track_changes_toggle(&app, &game_id, enabled)?;

    settings::apply_path_overrides(&mut state.games, &state.settings);
    Ok(DashboardData { games: state.games })
}

#[tauri::command]
fn toggle_auto_sync(
    app: tauri::AppHandle,
    game_id: String,
    enabled: bool,
) -> Result<DashboardData, String> {
    let _session = session::current(&app)?;
    let _operation = game_operations::acquire(&game_id)?;
    let mut state = settings::update_game_field(&app, &game_id, |g| {
        g.auto_sync = enabled;
    })?;

    settings::apply_path_overrides(&mut state.games, &state.settings);
    Ok(DashboardData { games: state.games })
}

// ── Device management commands ────────────────────────────

#[tauri::command]
async fn get_devices(app: tauri::AppHandle) -> Result<Vec<DeviceInfo>, String> {
    session::spawn_blocking(app.clone(), move || devices::get_devices_cmd(&app)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
async fn rename_device(
    app: tauri::AppHandle,
    device_id: String,
    name: String,
) -> Result<Vec<DeviceInfo>, String> {
    session::spawn_blocking(app.clone(), move || devices::rename_device_cmd(&app, device_id, name))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn remove_device(
    app: tauri::AppHandle,
    device_id: String,
) -> Result<Vec<DeviceInfo>, String> {
    session::spawn_blocking(app.clone(), move || devices::remove_device_cmd(&app, device_id))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // Must be first: a second launch (shortcut, deep link, Start menu) hands
        // its argv to the running tray app instead of starting another copy.
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            if !launch_shortcut::handle_args(app, &argv) {
                let _ = launch_shortcut::show_main(app, None);
            }
        }))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_google_auth::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            // Initialize the WatcherManager as managed state
            let manager = watcher::WatcherManager::new(app.handle().clone());
            app.manage(Arc::new(Mutex::new(manager)));

            // Start watchers for games that have tracking enabled
            watcher::init_watchers(app.handle());

            // Register this device in Firestore (if already authenticated — e.g. on subsequent launches)
            let app_for_device = app.handle().clone();
            if let Some(expected)=session::capture(&app_for_device) {
                std::thread::spawn(move || {
                    let Ok(_lease)=session::lease(&app_for_device,&expected) else {return};
                    devices::register_current_device(&app_for_device);
                });
            }

            // Startup cloud check: once signed in, wait for the desktop to settle, then
            // compare each game's cloud revision with this device and fast-forward
            // safe ones (setting `auto_pull_on_startup`, skipped on battery).
            let app_for_check = app.handle().clone();
            if session::capture(&app_for_check).is_some() {
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_secs(STARTUP_CHECK_DELAY_SECS));
                    let Some(expected) = session::capture(&app_for_check) else { return };
                    let Ok(_lease) = session::lease(&app_for_check, &expected) else { return };
                    sync::startup_check_all(&app_for_check);
                });
            }

            // Set up system tray icon and context menu
            tray::setup_tray(app).map_err(|e| e.to_string())?;

            // Register syncsave:// for this user. The installer registers it too;
            // this keeps dev builds and moved installs pointing at this exe.
            #[cfg(windows)]
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                if let Err(e) = app.deep_link().register_all() {
                    eprintln!("[shortcut] Failed to register {} scheme: {e}", launch_shortcut::URL_SCHEME);
                }
            }

            // Started from a play shortcut: open the launcher, keep the dashboard in the tray.
            let launched_from_shortcut = launch_shortcut::handle_args(app.handle(), std::env::args());

            // If "start minimised" is enabled, hide the main window
            let start_minimised = settings::get_settings(app.handle())
                .map(|s| s.start_minimised)
                .unwrap_or(false);
            if start_minimised || launched_from_shortcut {
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.hide();
                }
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            load_dashboard,
            add_manual_game,
            update_game,
            remove_game,
            clear_all_drive_data,
            check_auth_status,
            save_auth_tokens,
            get_oauth_credentials,
            logout,
            get_google_user_info,
            get_admin_config,
            update_admin_config,
            list_users,
            update_user_role,
            get_settings,
            update_settings,
            get_save_info,
            sync_game,
            sync_all_games,
            get_cloud_statuses,
            check_sync_structure_diff,
            restore_from_cloud,
            push_to_cloud,
            clean_excluded_drive_files,
            cleanup_drive_history,
            toggle_track_changes,
            toggle_auto_sync,
            launch_game,
            sync_and_launch_game,
            get_launch_shortcut_url,
            create_desktop_shortcut,
            show_dashboard,
            get_launch_target,
            validate_save_paths,
            get_browse_default_path,
            expand_save_path,
            contract_path,
            upload_game_logo,
            get_file_size,
            get_logo_data_url,
            list_game_drive_files_flat,
            list_game_drive_files,
            rename_game_drive_file,
            move_game_drive_file,
            delete_game_drive_file,
            create_version_backup,
            list_version_backups,
            restore_version_backup,
            delete_version_backup,
            get_devices,
            rename_device,
            remove_device,
        ])
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() != "main" {
                    // The launcher window closes normally.
                    return;
                }
                // Hide the window instead of closing — app stays in system tray
                let _ = window.hide();
                api.prevent_close();
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
