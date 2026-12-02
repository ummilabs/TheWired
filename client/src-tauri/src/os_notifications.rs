//! Keeps down the number of this app's notifications that macOS still shows
//! in Notification Center.
//!
//! This is about more than tidiness. Once the client listens for notification
//! clicks (`features/notifications/osNotify.ts`), the notification plugin
//! keeps one blocked thread and one half-second timer on the main run loop
//! for every notification that has been neither clicked nor cleared, for as
//! long as it sits in Notification Center. Measured on macOS 27.2: about
//! 0.7 ms of CPU per second for each one, so a few hundred unattended
//! mentions would cost a noticeable share of a core. The plugin cannot remove
//! a shown notification on macOS; removing one here ends its wait.
//!
//! Windows and Linux need nothing: a Windows toast stops waiting when it
//! leaves the screen, and Linux reports clicks over a single D-Bus connection.

/// Remove this app's delivered notifications except the `keep` newest, and
/// return how many were removed. Does nothing off macOS.
///
/// Not `async` on purpose: Tauri runs it on the main thread, where AppKit
/// expects to be called.
#[tauri::command]
pub fn os_notifications_trim(keep: usize) -> usize {
    #[cfg(target_os = "macos")]
    {
        macos::trim(keep)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = keep;
        0
    }
}

/// Positions of the entries to remove so that only the `keep` newest stay:
/// the oldest ones by delivery time. `delivered_at` is in seconds; an entry
/// with no known time counts as oldest.
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
fn oldest_beyond(delivered_at: &[f64], keep: usize) -> Vec<usize> {
    let excess = delivered_at.len().saturating_sub(keep);
    let mut order: Vec<usize> = (0..delivered_at.len()).collect();
    order.sort_by(|&a, &b| delivered_at[a].total_cmp(&delivered_at[b]));
    order.truncate(excess);
    order
}

#[cfg(target_os = "macos")]
mod macos {
    use objc2::runtime::{AnyClass, AnyObject};
    use objc2::msg_send;

    pub fn trim(keep: usize) -> usize {
        // The plugin posts through `NSUserNotificationCenter` (deprecated but
        // still delivering), so that is the centre to trim. Looked up by name:
        // if a future macOS drops the class, this turns into a no-op.
        let Some(class) = AnyClass::get(c"NSUserNotificationCenter") else {
            return 0;
        };
        // SAFETY: plain Foundation messages on the main thread, each with the
        // argument and return types its selector declares. Every receiver is
        // checked for null first, and the array is only read while it is held
        // by this autorelease scope.
        unsafe {
            let center: *mut AnyObject = msg_send![class, defaultUserNotificationCenter];
            if center.is_null() {
                return 0;
            }
            let delivered: *mut AnyObject = msg_send![center, deliveredNotifications];
            if delivered.is_null() {
                return 0;
            }
            let count: usize = msg_send![delivered, count];
            if count <= keep {
                return 0;
            }
            if keep == 0 {
                let _: () = msg_send![center, removeAllDeliveredNotifications];
                return count;
            }

            let notifications: Vec<*mut AnyObject> = (0..count)
                .map(|i| msg_send![delivered, objectAtIndex: i])
                .collect();
            let delivered_at: Vec<f64> = notifications
                .iter()
                .map(|&notification| {
                    let date: *mut AnyObject = msg_send![notification, actualDeliveryDate];
                    if date.is_null() {
                        0.0
                    } else {
                        msg_send![date, timeIntervalSince1970]
                    }
                })
                .collect();

            let remove = super::oldest_beyond(&delivered_at, keep);
            for &i in &remove {
                let _: () = msg_send![center, removeDeliveredNotification: notifications[i]];
            }
            remove.len()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::oldest_beyond;

    #[test]
    fn removes_nothing_at_or_under_the_limit() {
        assert!(oldest_beyond(&[], 3).is_empty());
        assert!(oldest_beyond(&[10.0, 20.0], 2).is_empty());
        assert!(oldest_beyond(&[10.0, 20.0], 5).is_empty());
    }

    #[test]
    fn removes_the_oldest_and_keeps_the_newest() {
        // Delivery order is not the array order.
        let delivered_at = [30.0, 10.0, 50.0, 20.0, 40.0];
        let mut remove = oldest_beyond(&delivered_at, 2);
        remove.sort_unstable();
        assert_eq!(remove, vec![0, 1, 3], "10, 20 and 30 go; 40 and 50 stay");
    }

    #[test]
    fn keeping_none_removes_all() {
        assert_eq!(oldest_beyond(&[5.0, 1.0, 3.0], 0).len(), 3);
    }

    #[test]
    fn an_unknown_delivery_time_counts_as_oldest() {
        assert_eq!(oldest_beyond(&[100.0, 0.0, 200.0], 2), vec![1]);
    }

    /// Without this the macOS webview stops running about four minutes after
    /// the window is minimised or hidden (measured: no relay messages, no
    /// timers, until it is shown again), so nothing could raise a notification.
    #[test]
    fn the_main_window_keeps_running_while_hidden() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("tauri.conf.json is valid JSON");
        let windows = config["app"]["windows"].as_array().expect("app.windows is a list");
        assert_eq!(windows.len(), 1, "one main window is expected");
        assert_eq!(windows[0]["backgroundThrottling"], "disabled");
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn the_command_does_nothing_off_macos() {
        assert_eq!(super::os_notifications_trim(0), 0);
    }
}
