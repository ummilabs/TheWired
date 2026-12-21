// OS authentication of the device owner.
//
// Two things in the keystore wait for it:
//
// - `keystore_get_secret_key`, the one command that hands the raw key to the
//   webview.
// - `keystore_delete_key`, for a key nobody has unlocked in this run (a row of
//   the list of stored keys): removing it ends the account for anyone without
//   a backup.
//
// The device owner proves presence the way the OS asks for it everywhere else:
//
// - macOS: LocalAuthentication, policy `DeviceOwnerAuthentication` (Touch ID,
//   Apple Watch or the login password). This runs for every keychain tier, not
//   only for the Touch ID item, so a key that landed in a weaker tier is not
//   easier to reveal or to remove.
// - Windows: Windows Hello (`UserConsentVerifier`), parented to the app window,
//   when the device has Hello set up.
// - Everywhere else, or when the OS has no way to authenticate the user right
//   now, the answer is `Unavailable`, and each caller decides what that means:
//   the reveal goes on, because the native confirm dialog it shows first is
//   its floor (`reveal_gate`); the removal is refused, because it has no such
//   floor (`removal_gate`).
//
// A cancelled or failed check refuses both. Neither ever falls back to a
// weaker check.

/// What the OS said about the device owner.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum OsAuthOutcome {
    /// The device owner authenticated.
    Verified,
    /// The OS can't authenticate anyone here (no Hello, no LocalAuthentication
    /// policy available, or a platform without either). The reason is logged.
    Unavailable(String),
    /// The user dismissed the prompt.
    Cancelled,
    /// The attempt failed (wrong password, too many tries, a system error).
    Failed(String),
}

/// Ask the OS to authenticate the device owner. Blocks until the prompt is
/// answered, so call it off the async runtime (`spawn_blocking`).
/// `reason` completes the sentence "The Wired is trying to …" on macOS and is
/// the whole message on Windows.
pub(crate) fn authenticate_device_owner(app: &tauri::AppHandle, reason: &str) -> OsAuthOutcome {
    platform::authenticate(app, reason)
}

#[cfg(target_os = "macos")]
mod platform {
    use super::OsAuthOutcome;
    use block2::RcBlock;
    use objc2::runtime::Bool;
    use objc2_foundation::{NSError, NSString};
    use objc2_local_authentication::{LAContext, LAError, LAPolicy};
    use std::sync::mpsc;

    pub(super) fn authenticate(_app: &tauri::AppHandle, reason: &str) -> OsAuthOutcome {
        let policy = LAPolicy::DeviceOwnerAuthentication;
        // SAFETY: plain Objective-C calls on a context we own for the whole
        // evaluation; the reply block only sends on a channel.
        unsafe {
            let context = LAContext::new();
            if let Err(err) = context.canEvaluatePolicy_error(policy) {
                return OsAuthOutcome::Unavailable(format!(
                    "LocalAuthentication can't evaluate the device owner policy ({})",
                    err.code()
                ));
            }
            let (tx, rx) = mpsc::channel::<Result<(), (isize, String)>>();
            let reply = RcBlock::new(move |success: Bool, error: *mut NSError| {
                let outcome = if success.as_bool() {
                    Ok(())
                } else if let Some(error) = error.as_ref() {
                    Err((error.code(), error.localizedDescription().to_string()))
                } else {
                    Err((0, "authentication failed".to_string()))
                };
                let _ = tx.send(outcome);
            });
            context.evaluatePolicy_localizedReason_reply(policy, &NSString::from_str(reason), &reply);
            // `context` stays alive until the reply arrives: dropping it would
            // cancel the evaluation.
            let answer = rx.recv();
            drop(context);
            match answer {
                Ok(Ok(())) => OsAuthOutcome::Verified,
                Ok(Err((code, message))) => classify(code, message),
                Err(_) => OsAuthOutcome::Failed("LocalAuthentication never replied".to_string()),
            }
        }
    }

    fn classify(code: isize, message: String) -> OsAuthOutcome {
        let code = LAError(code);
        if code == LAError::UserCancel || code == LAError::SystemCancel || code == LAError::AppCancel {
            OsAuthOutcome::Cancelled
        } else if code == LAError::PasscodeNotSet || code == LAError::NotInteractive {
            OsAuthOutcome::Unavailable(message)
        } else {
            OsAuthOutcome::Failed(message)
        }
    }
}

#[cfg(target_os = "windows")]
mod platform {
    use super::OsAuthOutcome;
    use tauri::Manager;
    use windows::core::HSTRING;
    use windows::Security::Credentials::UI::{
        UserConsentVerificationResult, UserConsentVerifier, UserConsentVerifierAvailability,
    };
    use windows::Win32::System::WinRT::IUserConsentVerifierInterop;
    use windows_future::IAsyncOperation;

    pub(super) fn authenticate(app: &tauri::AppHandle, reason: &str) -> OsAuthOutcome {
        let available = UserConsentVerifier::CheckAvailabilityAsync().and_then(|op| op.join());
        match available {
            Ok(a) if a == UserConsentVerifierAvailability::Available => {}
            Ok(a) => return OsAuthOutcome::Unavailable(format!("Windows Hello is not available ({})", a.0)),
            Err(e) => return OsAuthOutcome::Unavailable(format!("Windows Hello availability check failed: {e}")),
        }

        let message = HSTRING::from(reason);
        // Parent the prompt to the app window so it comes up in front of it.
        // Without a window it still works, but may open behind the app.
        let hwnd = app.get_webview_window("main").and_then(|w| w.hwnd().ok());
        let result = match hwnd {
            Some(hwnd) => windows::core::factory::<UserConsentVerifier, IUserConsentVerifierInterop>()
                .and_then(|interop| unsafe {
                    interop.RequestVerificationForWindowAsync::<IAsyncOperation<UserConsentVerificationResult>>(
                        hwnd, &message,
                    )
                })
                .and_then(|op| op.join()),
            None => UserConsentVerifier::RequestVerificationAsync(&message).and_then(|op| op.join()),
        };
        match result {
            Ok(r) if r == UserConsentVerificationResult::Verified => OsAuthOutcome::Verified,
            Ok(r) if r == UserConsentVerificationResult::Canceled => OsAuthOutcome::Cancelled,
            Ok(r)
                if r == UserConsentVerificationResult::DeviceNotPresent
                    || r == UserConsentVerificationResult::NotConfiguredForUser
                    || r == UserConsentVerificationResult::DisabledByPolicy =>
            {
                OsAuthOutcome::Unavailable(format!("Windows Hello is not available ({})", r.0))
            }
            Ok(r) => OsAuthOutcome::Failed(format!("Windows Hello verification failed ({})", r.0)),
            Err(e) => OsAuthOutcome::Failed(format!("Windows Hello verification failed: {e}")),
        }
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
mod platform {
    use super::OsAuthOutcome;

    pub(super) fn authenticate(_app: &tauri::AppHandle, _reason: &str) -> OsAuthOutcome {
        OsAuthOutcome::Unavailable("no OS authentication API on this platform".to_string())
    }
}
