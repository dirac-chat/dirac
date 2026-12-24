//! What a copy of the app that is about to restart, or to be replaced by an
//! installer, leaves for the next start: whether its window was away in the
//! tray, where it then stays, and where an update was asked for, which is
//! where a failed one is told.

use std::{
    fs,
    path::PathBuf,
    sync::OnceLock,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime};

use crate::questions::View;

const FILE: &str = "after-restart.json";
/// A start later than this is one of the user's own, who wants the window.
const COUNTS_FOR: Duration = Duration::from_secs(15 * 60);

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Left {
    /// The window was away.
    away: bool,
    /// The browser tab the restart was asked for in, by its name.
    tab: Option<String>,
    /// Seconds since 1970.
    at: u64,
}

impl Left {
    fn counts(&self, now: u64) -> bool {
        now.checked_sub(self.at)
            .is_some_and(|age| age < COUNTS_FOR.as_secs())
    }
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_secs())
}

fn file<R: Runtime>(app: &impl Manager<R>) -> Option<PathBuf> {
    Some(app.path().app_config_dir().ok()?.join(FILE))
}

/// Right before the app ends to come back.
pub(crate) fn keep(app: &AppHandle, away: bool, asked_in: &[View]) {
    let left = Left {
        away,
        tab: asked_in.iter().find_map(|view| match view {
            View::Tab(name) => Some(name.clone()),
            View::Window | View::Small => None,
        }),
        at: now(),
    };
    let kept = file(app).is_some_and(|file| {
        serde_json::to_vec(&left).is_ok_and(|bytes| fs::write(file, bytes).is_ok())
    });
    if !kept {
        eprintln!("the next start does not know what this one leaves");
    }
}

static LEFT: OnceLock<Left> = OnceLock::new();

/// As the app starts: whether its window is to stay away.
pub(crate) fn take<R: Runtime>(app: &impl Manager<R>) -> bool {
    LEFT.get_or_init(|| {
        let Some(file) = file(app) else {
            return Left::default();
        };
        let left = fs::read(&file)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Left>(&bytes).ok())
            .filter(|left| left.counts(now()));
        let _ = fs::remove_file(&file);
        left.unwrap_or_default()
    })
    .away
}

/// Where the update was asked for that the last copy went for.
#[cfg(windows)]
pub(crate) fn asked_in() -> Option<View> {
    View::of(None, LEFT.get()?.tab.as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn it_counts_for_the_restart_and_not_for_a_start_of_the_user_s_later() {
        let left = Left {
            away: true,
            tab: None,
            at: 1_000_000,
        };
        assert!(left.counts(1_000_000));
        assert!(left.counts(1_000_000 + 14 * 60));
        assert!(!left.counts(1_000_000 + 15 * 60));
        assert!(!left.counts(999_999), "a clock put back");
    }

    #[test]
    fn a_file_of_another_version_is_read_as_far_as_it_goes() {
        let left: Left = serde_json::from_str(r#"{"away":true,"at":7,"more":1}"#).unwrap();
        assert!(left.away && left.tab.is_none() && left.at == 7);
    }
}
