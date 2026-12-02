//! Keep Firebase routing independent of the Google Drive OAuth application.
pub const fn project_id(firebase: Option<&'static str>, legacy: Option<&'static str>) -> &'static str {
    match firebase {
        Some(value) => value,
        None => match legacy {
            Some(value) => value,
            None => "",
        },
    }
}

#[cfg(test)]
mod tests {
    use super::project_id;

    #[test]
    fn firebase_target_overrides_legacy_oauth_project() {
        assert_eq!(project_id(Some("app-sync-save"), Some("apps-491909")), "app-sync-save");
    }

    #[test]
    fn legacy_builds_keep_the_original_project() {
        assert_eq!(project_id(None, Some("apps-491909")), "apps-491909");
        assert_eq!(project_id(None, None), "");
    }

    #[test]
    fn explicit_empty_target_does_not_fall_back() {
        assert_eq!(project_id(Some(""), Some("apps-491909")), "");
    }
}
