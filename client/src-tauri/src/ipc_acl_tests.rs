//! Keeps the three places an app command is declared in step, and the two
//! capability files that grant plugin permissions.
//!
//! A built app serves its UI from an origin Tauri treats as remote, where a
//! command with no granted permission is refused (see `app_commands.rs`).
//! `tauri dev` is a local origin, so these lists drifting would otherwise only
//! show up as a dead command in a release build.

use std::collections::BTreeSet;

include!("app_commands.rs");

/// Command names registered in `generate_handler!` in `lib.rs`.
fn registered_commands() -> Vec<String> {
    let src = include_str!("lib.rs");
    let start = src
        .find("generate_handler![")
        .expect("lib.rs registers commands with generate_handler!");
    let block = &src[start..];
    let end = block.find("])").expect("generate_handler! block is closed");
    block[..end]
        .lines()
        .filter_map(|line| line.trim().trim_end_matches(',').rsplit_once("::"))
        .map(|(_, name)| name.to_string())
        .collect()
}

fn capability(file: &str) -> serde_json::Value {
    serde_json::from_str(file).expect("capability file is valid JSON")
}

fn strings(value: &serde_json::Value) -> Vec<String> {
    value
        .as_array()
        .expect("expected a JSON array")
        .iter()
        .filter_map(|v| v.as_str().map(str::to_string))
        .collect()
}

/// Identifiers of the permissions a capability file grants. A scoped entry (an
/// object, like `http:default` with its URL list) counts by its identifier.
fn permission_ids(file: &str) -> BTreeSet<String> {
    capability(file)["permissions"]
        .as_array()
        .expect("permissions is a JSON array")
        .iter()
        .map(|permission| {
            permission
                .as_str()
                .or_else(|| permission["identifier"].as_str())
                .expect("a permission is a string or an object with an identifier")
                .to_string()
        })
        .collect()
}

#[test]
fn every_registered_command_is_declared_for_the_acl() {
    let registered = registered_commands();
    assert!(!registered.is_empty(), "no commands parsed from lib.rs");

    let registered_set: BTreeSet<&str> = registered.iter().map(String::as_str).collect();
    let declared_set: BTreeSet<&str> = APP_COMMANDS.iter().copied().collect();

    assert_eq!(registered.len(), registered_set.len(), "duplicate in generate_handler!");
    assert_eq!(APP_COMMANDS.len(), declared_set.len(), "duplicate in APP_COMMANDS");
    assert_eq!(
        registered_set, declared_set,
        "generate_handler! in lib.rs and APP_COMMANDS in app_commands.rs must list the same commands"
    );
}

#[test]
fn every_declared_command_is_granted_to_the_main_window() {
    let cap = capability(include_str!("../capabilities/app-commands.json"));
    let granted: BTreeSet<String> = strings(&cap["permissions"]).into_iter().collect();
    let expected: BTreeSet<String> = APP_COMMANDS
        .iter()
        .map(|c| format!("allow-{}", c.replace('_', "-")))
        .collect();

    assert_eq!(
        granted, expected,
        "capabilities/app-commands.json must grant exactly one allow-<command> per APP_COMMANDS entry"
    );
    assert_eq!(strings(&cap["windows"]), ["main"]);
}

/// Window commands the webview calls that are in no default set:
/// `setContentProtected` keeps the window out of screen captures while a
/// secret key is shown (`features/settings/SecuritySettingsTab.tsx`),
/// `setFullscreen` backs the window-fullscreen button in calls and voice
/// channels (`lib/tauriWindow.ts`), and Tauri's drag script calls
/// `start_dragging` for `data-tauri-drag-region` (`components/layout/TopBar.tsx`).
const WINDOW_PERMISSIONS: [&str; 3] = [
    "core:window:allow-set-content-protected",
    "core:window:allow-set-fullscreen",
    "core:window:allow-start-dragging",
];

#[test]
fn window_permissions_are_granted_on_both_origins() {
    for file in [
        include_str!("../capabilities/default.json"),
        include_str!("../capabilities/localhost.json"),
    ] {
        let granted = permission_ids(file);
        for permission in WINDOW_PERMISSIONS {
            assert!(
                granted.contains(permission),
                "capability {} does not grant {permission}",
                capability(file)["identifier"]
            );
        }
    }
}

#[test]
fn the_dev_and_production_origins_get_the_same_plugin_permissions() {
    // `default.json` has no `remote` block, so it covers `tauri dev` only, and
    // `localhost.json` covers the built app. A permission granted in just the
    // first works in development and is refused in a release build, usually
    // without a visible error. Scopes may differ (dev may fetch loopback URLs).
    let dev = permission_ids(include_str!("../capabilities/default.json"));
    let production = permission_ids(include_str!("../capabilities/localhost.json"));

    let dev_only: Vec<&String> = dev.difference(&production).collect();
    let production_only: Vec<&String> = production.difference(&dev).collect();
    assert!(
        dev_only.is_empty() && production_only.is_empty(),
        "capabilities/default.json and capabilities/localhost.json must grant the same permissions; \
         only in default.json (refused in built apps): {dev_only:?}; only in localhost.json: {production_only:?}"
    );
}

#[test]
fn the_page_has_no_file_system_permission() {
    // The page needs the bytes of an attachment dropped on it and nothing else:
    // `dropped_file_read` gives it those and checks the path itself. A
    // permission of the file system plugin would open more than that.
    for file in [
        include_str!("../capabilities/default.json"),
        include_str!("../capabilities/localhost.json"),
        include_str!("../capabilities/app-commands.json"),
    ] {
        let granted: Vec<String> =
            permission_ids(file).into_iter().filter(|id| id.starts_with("fs:")).collect();
        assert!(granted.is_empty(), "capability {} grants {granted:?}", capability(file)["identifier"]);
    }
}

#[test]
fn commands_are_granted_on_the_dev_origin_and_only_the_production_origin() {
    let cap = capability(include_str!("../capabilities/app-commands.json"));
    let plugins = capability(include_str!("../capabilities/localhost.json"));

    // `local` defaults to true; an explicit false would break `tauri dev`.
    assert_ne!(cap["local"], serde_json::Value::Bool(false));

    let urls = strings(&cap["remote"]["urls"]);
    assert_eq!(urls.len(), 1, "exactly one remote origin may reach the app commands");
    assert!(!urls[0].contains('*'), "the remote origin must be exact, no wildcards");
    assert_eq!(
        urls,
        strings(&plugins["remote"]["urls"]),
        "app commands and plugin commands must be granted to the same production origin"
    );
}

#[test]
fn the_http_scope_of_the_built_app_is_https_only() {
    // A loopback entry here would give every script in the page all of this
    // computer's ports, with any path, method and header, and every answer. A
    // local AI engine is asked through `llm_local_request` instead
    // (src/llm/local.rs).
    let cap = capability(include_str!("../capabilities/localhost.json"));
    let http = cap["permissions"]
        .as_array()
        .expect("permissions is a JSON array")
        .iter()
        .find(|permission| permission["identifier"] == "http:default")
        .expect("the HTTP plugin's scope is declared");
    let allowed = http["allow"].as_array().expect("the scope is a JSON array");
    assert!(!allowed.is_empty());
    for entry in allowed {
        let url = entry["url"].as_str().expect("a scope entry has a url");
        assert!(url.starts_with("https://"), "{url} is not https");
    }
}

/// What the client's OS notification code calls: the notification plugin and
/// its click listener (`features/notifications/osNotify.ts`), bringing the
/// window forward on a click, and the dock / taskbar badge and attention
/// request (`osBadge.ts`). None of these are in a default set.
const OS_NOTIFICATION_PERMISSIONS: [&str; 12] = [
    "notification:allow-is-permission-granted",
    "notification:allow-request-permission",
    "notification:allow-notify",
    "notification:allow-register-listener",
    "notification:allow-remove-listener",
    "core:window:allow-set-badge-count",
    "core:window:allow-set-badge-label",
    "core:window:allow-set-overlay-icon",
    "core:window:allow-request-user-attention",
    "core:window:allow-show",
    "core:window:allow-unminimize",
    "core:window:allow-set-focus",
];

#[test]
fn os_notification_permissions_are_granted_on_both_origins() {
    // `default.json` is the `tauri dev` origin, `localhost.json` the built
    // app's. Granted in only the first, notifications work in development and
    // are refused in a release build.
    for file in [
        include_str!("../capabilities/default.json"),
        include_str!("../capabilities/localhost.json"),
    ] {
        let cap = capability(file);
        let granted: BTreeSet<String> = strings(&cap["permissions"]).into_iter().collect();
        for permission in OS_NOTIFICATION_PERMISSIONS {
            assert!(
                granted.contains(permission),
                "capability {} does not grant {permission}",
                cap["identifier"]
            );
        }
    }
}
