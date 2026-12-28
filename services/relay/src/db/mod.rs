pub mod backend;
pub mod community;
pub mod dm_relay_list;
pub mod event_store;
pub mod group_store;
pub mod membership_source;
pub mod migrations;
pub mod moderation;
pub mod pool;
pub mod slow_mode;
pub mod space_permissions;

pub use backend::Db;
pub use group_store::{GroupChange, GroupRole, GroupUpdate, MemberOp};

/// SQLite-backed store for the embedded in-process relay (M6).
#[cfg(feature = "embedded")]
pub mod sqlite;

/// SQLite-backed NIP-29 group store for the embedded in-process relay (M6).
#[cfg(feature = "embedded")]
pub mod sqlite_groups;
