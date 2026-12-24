//! Keeps macOS from napping the app while its window is closed to the
//! background.
//!
//! About half a minute after an app's last window leaves the screen, macOS
//! puts its process into App Nap: every thread drops to the lowest priority
//! band and its timers are coalesced. "Keep running in the background"
//! promises that notifications, calls and a self-hosted space carry on, and
//! all of them pass through this process: it signs and decrypts for the page,
//! posts the notifications and runs the embedded relay.
//!
//! So from the moment the window is hidden until it is back, the app holds an
//! `NSProcessInfo` activity, the documented way to say that an app is doing
//! something its user asked for and must not be napped.
//!
//! - **The Mac and its display still go to sleep.** The options are the
//!   "allowing idle system sleep" ones; a test below pins that.
//! - **This does not reach the page.** WebKit runs the page in helper
//!   processes of its own and moves them to background priority whenever no
//!   window shows it. `backgroundThrottling: "disabled"` stops them from being
//!   suspended, not from being slowed, and no public interface changes that.
//!   See `docs/KNOWN_ISSUES.md`.

use std::sync::{Mutex, PoisonError};

use objc2::rc::Retained;
use objc2::runtime::{NSObjectProtocol, ProtocolObject};
use objc2_foundation::{NSActivityOptions, NSProcessInfo, NSString};

/// "The person started this and is waiting on it", without the bit that keeps
/// an idle Mac awake. It carries no display bit either.
const OPTIONS: NSActivityOptions = NSActivityOptions::UserInitiatedAllowingIdleSystemSleep;

/// Shown by `pmset -g assertions` and in power logs.
const REASON: &str = "Receiving messages and calls while the window is closed";

/// What `beginActivityWithOptions:reason:` hands back, to be given to
/// `endActivity:` once.
struct Activity(Retained<ProtocolObject<dyn NSObjectProtocol>>);

// SAFETY: the token is an opaque object this module never messages. It is
// only passed back to `NSProcessInfo`, which may be used from any thread, and
// the mutex around it means one thread at a time does that.
unsafe impl Send for Activity {}

/// The activity, while one is held.
#[derive(Default)]
pub struct Awake {
    activity: Mutex<Option<Activity>>,
}

impl Awake {
    /// Holds the nap off (`true`) or lets macOS decide again (`false`).
    /// Saying the same thing twice changes nothing.
    pub fn set(&self, held: bool) {
        let mut activity = self.activity.lock().unwrap_or_else(PoisonError::into_inner);
        if held {
            if activity.is_none() {
                let reason = NSString::from_str(REASON);
                let token = NSProcessInfo::processInfo().beginActivityWithOptions_reason(OPTIONS, &reason);
                *activity = Some(Activity(token));
            }
        } else if let Some(Activity(token)) = activity.take() {
            // SAFETY: `token` came from `beginActivityWithOptions:reason:` and
            // was just taken out of the slot, so it is ended exactly once.
            unsafe { NSProcessInfo::processInfo().endActivity(&token) };
        }
    }

    #[cfg(test)]
    fn token(&self) -> Option<*const ProtocolObject<dyn NSObjectProtocol>> {
        let activity = self.activity.lock().unwrap_or_else(PoisonError::into_inner);
        activity.as_ref().map(|Activity(token)| Retained::as_ptr(token))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_mac_and_its_display_may_still_sleep() {
        assert!(!OPTIONS.contains(NSActivityOptions::IdleSystemSleepDisabled));
        assert!(!OPTIONS.contains(NSActivityOptions::IdleDisplaySleepDisabled));
        // Nor the timing precision meant for audio and the like.
        assert!(!OPTIONS.intersects(NSActivityOptions::LatencyCritical));
        // What is left is Apple's `NSActivityUserInitiatedAllowingIdleSystemSleep`.
        assert_eq!(OPTIONS.bits(), 0x00EF_FFFF);
    }

    #[test]
    fn nothing_is_held_until_asked() {
        assert!(Awake::default().token().is_none());
    }

    #[test]
    fn one_activity_is_held_however_often_it_is_asked_for() {
        let awake = Awake::default();
        awake.set(true);
        let first = awake.token().expect("an activity is held");
        awake.set(true);
        assert_eq!(awake.token(), Some(first));
        awake.set(false);
        assert!(awake.token().is_none());
        // Letting go of nothing is fine, and so is holding again afterwards.
        awake.set(false);
        awake.set(true);
        assert!(awake.token().is_some());
        awake.set(false);
    }
}
