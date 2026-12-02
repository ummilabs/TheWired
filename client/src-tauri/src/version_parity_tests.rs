//! Keeps each Tauri crate on the same major.minor as its npm package.
//!
//! `tauri build` starts by comparing the two sides and stops on a difference
//! ("Found version mismatched Tauri packages"): `tauri` against
//! `@tauri-apps/api`, and `tauri-plugin-<name>` against
//! `@tauri-apps/plugin-<name>`. Nothing else in CI runs `tauri build`, and the
//! crates and the npm packages are updated by separate pull requests, so one
//! side moving alone would otherwise first show up at a release.
//!
//! The test reads the resolved versions from the two lockfiles, which is what
//! a `--locked` / `--frozen-lockfile` build installs. `@tauri-apps/cli` is held
//! to the `tauri` crate's line as well. The CLI's own check does not cover it;
//! it is released on the same minor line as the crate and `@tauri-apps/api`.

use std::collections::{BTreeMap, BTreeSet};

/// The pnpm workspace entry of the desktop client in `pnpm-lock.yaml`.
const CLIENT_IMPORTER: &str = "client";

const NPM_SCOPE: &str = "@tauri-apps/";

/// The crate an `@tauri-apps/*` package must match, if it has one.
fn crate_for(npm_name: &str) -> Option<String> {
    let name = npm_name.strip_prefix(NPM_SCOPE)?;
    match name {
        "api" | "cli" => Some("tauri".to_string()),
        _ => name
            .strip_prefix("plugin-")
            .map(|plugin| format!("tauri-plugin-{plugin}")),
    }
}

/// Every version of each crate in a `Cargo.lock`.
fn locked_crates(cargo_lock: &str) -> BTreeMap<String, BTreeSet<String>> {
    let mut crates: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let mut name: Option<&str> = None;
    for line in cargo_lock.lines() {
        if line == "[[package]]" {
            name = None;
        } else if let Some(value) = line.strip_prefix("name = ") {
            name = Some(value.trim_matches('"'));
        } else if let (Some(name), Some(value)) = (name, line.strip_prefix("version = ")) {
            crates
                .entry(name.to_string())
                .or_default()
                .insert(value.trim_matches('"').to_string());
        }
    }
    crates
}

/// The `@tauri-apps/*` packages `client/package.json` depends on.
fn declared_npm_packages(package_json: &str) -> BTreeSet<String> {
    let manifest: serde_json::Value =
        serde_json::from_str(package_json).expect("client/package.json is valid JSON");
    ["dependencies", "devDependencies"]
        .iter()
        .filter_map(|section| manifest[section].as_object())
        .flat_map(|section| section.keys())
        .filter(|name| name.starts_with(NPM_SCOPE))
        .cloned()
        .collect()
}

/// The version `pnpm-lock.yaml` resolves each of the client's direct
/// dependencies to. The importer block looks like this:
///
/// ```yaml
/// importers:
///   client:
///     dependencies:
///       '@tauri-apps/api':
///         specifier: ^2.12.5
///         version: 2.12.5
/// ```
fn locked_npm_packages(pnpm_lock: &str) -> BTreeMap<String, String> {
    let mut packages = BTreeMap::new();
    let mut in_importers = false;
    let mut in_client = false;
    let mut package: Option<String> = None;
    for line in pnpm_lock.lines() {
        let text = line.trim_start();
        if text.is_empty() {
            continue;
        }
        let unquote = |value: &str| value.trim_matches(|c| c == '\'' || c == '"').to_string();
        match line.len() - text.len() {
            0 => {
                in_importers = text == "importers:";
                in_client = false;
                package = None;
            }
            2 if in_importers => {
                in_client = text.strip_suffix(':').map(unquote).as_deref() == Some(CLIENT_IMPORTER);
                package = None;
            }
            4 => package = None,
            6 if in_client => package = text.strip_suffix(':').map(unquote),
            8 if in_client => {
                if let (Some(name), Some(version)) = (&package, text.strip_prefix("version: ")) {
                    // A version can carry its peers: `2.14.0(react@19.3.1)`.
                    let version = version.split('(').next().unwrap_or(version);
                    packages.insert(name.clone(), unquote(version));
                }
            }
            _ => {}
        }
    }
    packages
}

/// `"2.12.5"` to `(2, 12)`.
fn major_minor(version: &str) -> Option<(u64, u64)> {
    let mut parts = version.split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    parts.next()?;
    Some((major, minor))
}

/// One line per problem; empty when every pair is on the same major.minor.
fn version_problems(cargo_lock: &str, package_json: &str, pnpm_lock: &str) -> Vec<String> {
    let crates = locked_crates(cargo_lock);
    let npm_locked = locked_npm_packages(pnpm_lock);
    let mut problems = Vec::new();

    for npm_name in declared_npm_packages(package_json) {
        let Some(crate_name) = crate_for(&npm_name) else {
            continue;
        };
        let Some(npm_version) = npm_locked.get(&npm_name) else {
            problems.push(format!(
                "{npm_name} is in client/package.json but pnpm-lock.yaml resolves no version for it"
            ));
            continue;
        };
        let Some(crate_versions) = crates.get(&crate_name) else {
            problems.push(format!(
                "{npm_name} (v{npm_version}) has no {crate_name} crate in Cargo.lock"
            ));
            continue;
        };
        for crate_version in crate_versions {
            match (major_minor(crate_version), major_minor(npm_version)) {
                (Some(on_crate), Some(on_npm)) if on_crate == on_npm => {}
                (Some(_), Some(_)) => problems.push(format!(
                    "{crate_name} (v{crate_version}) : {npm_name} (v{npm_version})"
                )),
                _ => problems.push(format!(
                    "{crate_name} (v{crate_version}) : {npm_name} (v{npm_version}) could not be read as versions"
                )),
            }
        }
    }
    problems
}

#[test]
fn tauri_crates_and_npm_packages_are_on_the_same_minor() {
    let cargo_lock = include_str!("../Cargo.lock");
    let package_json = include_str!("../../package.json");
    let pnpm_lock = include_str!("../../../pnpm-lock.yaml");

    // An empty comparison would pass for the wrong reason.
    let declared = declared_npm_packages(package_json);
    assert!(
        declared.contains("@tauri-apps/api") && declared.contains("@tauri-apps/cli"),
        "expected @tauri-apps/api and @tauri-apps/cli in client/package.json, found {declared:?}"
    );

    let problems = version_problems(cargo_lock, package_json, pnpm_lock);
    assert!(
        problems.is_empty(),
        "a Tauri crate (client/src-tauri/Cargo.lock) and its npm package (pnpm-lock.yaml) must be \
         on the same major.minor, or `tauri build` stops at its version check. Move both sides in \
         the same change:\n  {}",
        problems.join("\n  ")
    );
}

// The checks below run the comparison on small made-up lockfiles, so the test
// above cannot go quiet because a parser stopped finding anything.

const CARGO_LOCK: &str = r#"
version = 4

[[package]]
name = "tauri"
version = "2.12.5"
source = "registry+https://github.com/rust-lang/crates.io-index"
dependencies = [
 "tauri-utils",
]

[[package]]
name = "tauri-plugin-http"
version = "2.9.0"
source = "registry+https://github.com/rust-lang/crates.io-index"

[[package]]
name = "tauri-plugin-log"
version = "2.10.2"
source = "registry+https://github.com/rust-lang/crates.io-index"
"#;

const PACKAGE_JSON: &str = r#"{
  "dependencies": {
    "@tauri-apps/api": "^2.12.5",
    "@tauri-apps/plugin-http": "^2.9.0",
    "react": "^19.3.1"
  },
  "devDependencies": {
    "@tauri-apps/cli": "^2.12.6"
  }
}"#;

const PNPM_LOCK: &str = r#"lockfileVersion: '9.0'

importers:

  .:
    devDependencies:
      '@tauri-apps/api':
        specifier: ^1.0.0
        version: 1.0.0

  client:
    dependencies:
      '@tauri-apps/api':
        specifier: ^2.12.5
        version: 2.12.5
      '@tauri-apps/plugin-http':
        specifier: ^2.9.0
        version: 2.9.0
      react:
        specifier: ^19.3.1
        version: 19.3.1
    devDependencies:
      '@tauri-apps/cli':
        specifier: ^2.12.6
        version: 2.12.6

  services/landing:
    dependencies:
      '@tauri-apps/plugin-http':
        specifier: ^1.0.0
        version: 1.0.0

packages:

  '@tauri-apps/api@2.12.5':
    resolution: {integrity: sha512-made-up}
"#;

#[test]
fn matching_minors_pass() {
    assert_eq!(
        version_problems(CARGO_LOCK, PACKAGE_JSON, PNPM_LOCK),
        Vec::<String>::new()
    );
}

#[test]
fn a_patch_difference_passes() {
    let cargo_lock = CARGO_LOCK.replace("version = \"2.12.5\"", "version = \"2.12.9\"");
    assert_eq!(
        version_problems(&cargo_lock, PACKAGE_JSON, PNPM_LOCK),
        Vec::<String>::new()
    );
}

#[test]
fn a_plugin_crate_ahead_of_its_npm_package_fails() {
    let cargo_lock = CARGO_LOCK.replace("version = \"2.9.0\"", "version = \"2.10.0\"");
    assert_eq!(
        version_problems(&cargo_lock, PACKAGE_JSON, PNPM_LOCK),
        ["tauri-plugin-http (v2.10.0) : @tauri-apps/plugin-http (v2.9.0)"]
    );
}

#[test]
fn a_plugin_npm_package_behind_its_crate_fails() {
    let pnpm_lock = PNPM_LOCK.replace("version: 2.9.0", "version: 2.8.3");
    assert_eq!(
        version_problems(CARGO_LOCK, PACKAGE_JSON, &pnpm_lock),
        ["tauri-plugin-http (v2.9.0) : @tauri-apps/plugin-http (v2.8.3)"]
    );
}

#[test]
fn the_api_and_cli_packages_ahead_of_the_tauri_crate_fail() {
    let pnpm_lock = PNPM_LOCK
        .replace("version: 2.12.5", "version: 2.13.0")
        .replace("version: 2.12.6", "version: 2.13.0");
    assert_eq!(
        version_problems(CARGO_LOCK, PACKAGE_JSON, &pnpm_lock),
        [
            "tauri (v2.12.5) : @tauri-apps/api (v2.13.0)",
            "tauri (v2.12.5) : @tauri-apps/cli (v2.13.0)",
        ]
    );
}

#[test]
fn a_major_difference_fails() {
    let cargo_lock = CARGO_LOCK.replace("version = \"2.12.5\"", "version = \"3.12.5\"");
    assert_eq!(
        version_problems(&cargo_lock, PACKAGE_JSON, PNPM_LOCK),
        [
            "tauri (v3.12.5) : @tauri-apps/api (v2.12.5)",
            "tauri (v3.12.5) : @tauri-apps/cli (v2.12.6)",
        ]
    );
}

#[test]
fn a_version_with_peers_is_read_without_them() {
    let pnpm_lock = PNPM_LOCK.replace("version: 2.9.0", "version: 2.9.0(@tauri-apps/api@2.12.5)");
    assert_eq!(
        locked_npm_packages(&pnpm_lock)["@tauri-apps/plugin-http"],
        "2.9.0"
    );
}

#[test]
fn only_the_client_importer_is_read() {
    let packages = locked_npm_packages(PNPM_LOCK);
    assert_eq!(packages["@tauri-apps/api"], "2.12.5");
    assert_eq!(packages["@tauri-apps/plugin-http"], "2.9.0");
    assert_eq!(packages["@tauri-apps/cli"], "2.12.6");
    assert_eq!(packages["react"], "19.3.1");
    assert_eq!(packages.len(), 4);
}

#[test]
fn a_package_the_lockfile_does_not_resolve_fails() {
    let pnpm_lock = PNPM_LOCK.replace("  client:", "  renamed:");
    let problems = version_problems(CARGO_LOCK, PACKAGE_JSON, &pnpm_lock);
    assert_eq!(problems.len(), 3, "{problems:?}");
    assert!(problems[0].contains("resolves no version"), "{problems:?}");
}

#[test]
fn an_npm_plugin_without_its_crate_fails() {
    let cargo_lock = CARGO_LOCK.replace("tauri-plugin-http", "tauri-plugin-other");
    assert_eq!(
        version_problems(&cargo_lock, PACKAGE_JSON, PNPM_LOCK),
        ["@tauri-apps/plugin-http (v2.9.0) has no tauri-plugin-http crate in Cargo.lock"]
    );
}

#[test]
fn a_crate_without_an_npm_package_is_not_compared() {
    // tauri-plugin-log is in CARGO_LOCK and has no npm counterpart in
    // PACKAGE_JSON, like the Rust-only plugins the shell uses.
    let cargo_lock = CARGO_LOCK.replace("version = \"2.10.2\"", "version = \"9.9.9\"");
    assert_eq!(
        version_problems(&cargo_lock, PACKAGE_JSON, PNPM_LOCK),
        Vec::<String>::new()
    );
}
