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
//
// When there is no prompt to show, the answer says which of two things is
// true, because they are not the same:
//
// - `NoWayToCheck`: this computer cannot authenticate its owner at all. Linux
//   and any platform with no such API; Windows with no Hello device, Hello not
//   set up for this user, or Hello turned off by policy; a Mac with no login
//   password. Only the availability question, asked before any prompt, gives
//   this answer.
// - `CouldNotAsk`: a check exists but could not be asked right now: Hello is
//   busy, the session cannot show a prompt, the availability question itself
//   failed, the OS answered with a code this file does not know, or a prompt
//   that had been started reported the check gone. Asking again later may
//   work; a second try reads the availability afresh.
//
// Each caller decides what they mean. The reveal goes on for both, because
// the native confirm dialog it shows first is its floor (`reveal_gate`). A
// removal goes on only where there is no way to check (the owner's decision:
// signing in asks for nothing there either, so the dialog's warning is all
// there is), and is refused when the check could not be asked
// (`removal_gate`).
//
// A cancelled or failed check refuses both. Neither ever falls back to a
// weaker check.
//
// The codes are classified by plain functions over the OS's numbers
// (`mac_cannot_evaluate`, `mac_evaluation_failed`, `windows_availability`,
// `windows_verification`), so every platform's test job checks all of them;
// a test on each platform pins the numbers to its SDK's constants.

/// What the OS said about the device owner.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum OsAuthOutcome {
    /// The device owner authenticated.
    Verified,
    /// This computer has no way to authenticate its owner at all. The reason
    /// is logged.
    NoWayToCheck(String),
    /// A check exists but could not be asked right now. The reason is logged.
    CouldNotAsk(String),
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

/// LocalAuthentication's error codes (`LAError`) that this file tells apart.
/// `sdk_codes_tests` checks them against the SDK on a Mac.
#[allow(dead_code)]
mod la_error {
    pub(crate) const AUTHENTICATION_FAILED: isize = -1;
    pub(crate) const USER_CANCEL: isize = -2;
    pub(crate) const SYSTEM_CANCEL: isize = -4;
    pub(crate) const PASSCODE_NOT_SET: isize = -5;
    pub(crate) const APP_CANCEL: isize = -9;
    pub(crate) const NOT_INTERACTIVE: isize = -1004;
}

/// Windows Hello's answers, as numbers. The availability question
/// (`UserConsentVerifierAvailability`) and the verification
/// (`UserConsentVerificationResult`) share 1 to 4. `sdk_codes_tests` checks
/// them against the SDK on Windows.
#[allow(dead_code)]
mod hello {
    pub(crate) const AVAILABLE: i32 = 0;
    pub(crate) const VERIFIED: i32 = 0;
    pub(crate) const DEVICE_NOT_PRESENT: i32 = 1;
    pub(crate) const NOT_CONFIGURED_FOR_USER: i32 = 2;
    pub(crate) const DISABLED_BY_POLICY: i32 = 3;
    pub(crate) const DEVICE_BUSY: i32 = 4;
    pub(crate) const RETRIES_EXHAUSTED: i32 = 5;
    pub(crate) const CANCELED: i32 = 6;
}

/// macOS, before any prompt: why `canEvaluatePolicy` said no. Only "no
/// password set" means the Mac cannot authenticate its owner; any other
/// reason, known or not, leaves a Mac that may have one.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn mac_cannot_evaluate(code: isize) -> OsAuthOutcome {
    if code == la_error::PASSCODE_NOT_SET {
        OsAuthOutcome::NoWayToCheck(format!("this Mac has no login password ({code})"))
    } else {
        OsAuthOutcome::CouldNotAsk(format!("LocalAuthentication can't evaluate the device owner policy ({code})"))
    }
}

/// macOS, once the prompt was asked for: why `evaluatePolicy` said no. The
/// policy could be evaluated a moment ago, so "no password" or "can't show a
/// prompt" here is not taken to mean there is no check: a second try asks
/// `canEvaluatePolicy` again.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn mac_evaluation_failed(code: isize, message: String) -> OsAuthOutcome {
    if code == la_error::USER_CANCEL || code == la_error::SYSTEM_CANCEL || code == la_error::APP_CANCEL {
        OsAuthOutcome::Cancelled
    } else if code == la_error::PASSCODE_NOT_SET || code == la_error::NOT_INTERACTIVE {
        OsAuthOutcome::CouldNotAsk(message)
    } else {
        OsAuthOutcome::Failed(message)
    }
}

/// Windows, before any prompt: `None` when Hello can be asked. No device,
/// not set up for this user, or turned off by policy mean the computer cannot
/// authenticate its owner. Busy, and any answer not listed here, leave a
/// computer that may have Hello.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) fn windows_availability(code: i32) -> Option<OsAuthOutcome> {
    if code == hello::AVAILABLE {
        None
    } else if code == hello::DEVICE_NOT_PRESENT
        || code == hello::NOT_CONFIGURED_FOR_USER
        || code == hello::DISABLED_BY_POLICY
    {
        Some(OsAuthOutcome::NoWayToCheck(format!("Windows Hello is not set up on this computer ({code})")))
    } else {
        Some(OsAuthOutcome::CouldNotAsk(format!("Windows Hello can't be asked right now ({code})")))
    }
}

/// Windows, once the prompt was asked for: what the verification answered.
/// Hello said it was there a moment ago, so an answer that says it is not is
/// not taken to mean there is no check: a second try asks the availability
/// again. Busy and too many tries count as failed, as they always have.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) fn windows_verification(code: i32) -> OsAuthOutcome {
    if code == hello::VERIFIED {
        OsAuthOutcome::Verified
    } else if code == hello::CANCELED {
        OsAuthOutcome::Cancelled
    } else if code == hello::DEVICE_NOT_PRESENT
        || code == hello::NOT_CONFIGURED_FOR_USER
        || code == hello::DISABLED_BY_POLICY
    {
        OsAuthOutcome::CouldNotAsk(format!("Windows Hello went away during the check ({code})"))
    } else {
        OsAuthOutcome::Failed(format!("Windows Hello verification failed ({code})"))
    }
}

/// A platform with no API to authenticate the device owner.
#[cfg_attr(any(target_os = "macos", target_os = "windows"), allow(dead_code))]
pub(crate) fn without_an_api() -> OsAuthOutcome {
    OsAuthOutcome::NoWayToCheck("no OS authentication API on this platform".to_string())
}

#[cfg(target_os = "macos")]
mod platform {
    use super::OsAuthOutcome;
    use block2::RcBlock;
    use objc2::runtime::Bool;
    use objc2_foundation::{NSError, NSString};
    use objc2_local_authentication::{LAContext, LAPolicy};
    use std::sync::mpsc;

    pub(super) fn authenticate(_app: &tauri::AppHandle, reason: &str) -> OsAuthOutcome {
        let policy = LAPolicy::DeviceOwnerAuthentication;
        // SAFETY: plain Objective-C calls on a context we own for the whole
        // evaluation; the reply block only sends on a channel.
        unsafe {
            let context = LAContext::new();
            if let Err(err) = context.canEvaluatePolicy_error(policy) {
                return super::mac_cannot_evaluate(err.code());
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
                Ok(Err((code, message))) => super::mac_evaluation_failed(code, message),
                Err(_) => OsAuthOutcome::Failed("LocalAuthentication never replied".to_string()),
            }
        }
    }
}

#[cfg(target_os = "windows")]
mod platform {
    use super::OsAuthOutcome;
    use tauri::Manager;
    use windows::core::HSTRING;
    use windows::Security::Credentials::UI::{UserConsentVerificationResult, UserConsentVerifier};
    use windows::Win32::System::WinRT::IUserConsentVerifierInterop;
    use windows_future::IAsyncOperation;

    pub(super) fn authenticate(app: &tauri::AppHandle, reason: &str) -> OsAuthOutcome {
        match UserConsentVerifier::CheckAvailabilityAsync().and_then(|op| op.join()) {
            Ok(available) => {
                if let Some(no_prompt) = super::windows_availability(available.0) {
                    return no_prompt;
                }
            }
            // The question itself failed: that says nothing about whether
            // Hello is set up.
            Err(e) => return OsAuthOutcome::CouldNotAsk(format!("Windows Hello availability check failed: {e}")),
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
            Ok(r) => super::windows_verification(r.0),
            Err(e) => OsAuthOutcome::Failed(format!("Windows Hello verification failed: {e}")),
        }
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
mod platform {
    use super::OsAuthOutcome;

    pub(super) fn authenticate(_app: &tauri::AppHandle, _reason: &str) -> OsAuthOutcome {
        super::without_an_api()
    }
}

/// What each code the OS can answer with means. Plain numbers, so these run
/// on every platform's test job.
#[cfg(test)]
mod classification_tests {
    use super::*;

    fn is_no_way_to_check(outcome: &OsAuthOutcome) -> bool {
        matches!(outcome, OsAuthOutcome::NoWayToCheck(_))
    }

    fn is_could_not_ask(outcome: &OsAuthOutcome) -> bool {
        matches!(outcome, OsAuthOutcome::CouldNotAsk(_))
    }

    #[test]
    fn a_platform_with_no_api_has_no_way_to_check() {
        assert!(is_no_way_to_check(&without_an_api()), "{:?}", without_an_api());
    }

    #[test]
    fn a_mac_with_no_login_password_has_no_way_to_check() {
        let outcome = mac_cannot_evaluate(la_error::PASSCODE_NOT_SET);
        assert!(is_no_way_to_check(&outcome), "{outcome:?}");
    }

    /// Every other reason `canEvaluatePolicy` gives, known or not, leaves a
    /// Mac that may well have a password: ask again later.
    #[test]
    fn a_mac_that_cannot_ask_right_now_still_has_a_check() {
        for code in [la_error::NOT_INTERACTIVE, -10, -6, -7, -8, -11, 0, 1, -9999] {
            let outcome = mac_cannot_evaluate(code);
            assert!(is_could_not_ask(&outcome), "{code}: {outcome:?}");
        }
    }

    /// Once the prompt was asked for, there is a check: nothing it answers
    /// makes the Mac one without.
    #[test]
    fn what_a_mac_prompt_answers() {
        for code in [la_error::USER_CANCEL, la_error::SYSTEM_CANCEL, la_error::APP_CANCEL] {
            assert_eq!(mac_evaluation_failed(code, "cancelled".into()), OsAuthOutcome::Cancelled, "{code}");
        }
        for code in [la_error::PASSCODE_NOT_SET, la_error::NOT_INTERACTIVE] {
            let outcome = mac_evaluation_failed(code, "gone".into());
            assert_eq!(outcome, OsAuthOutcome::CouldNotAsk("gone".into()), "{code}");
        }
        for code in [la_error::AUTHENTICATION_FAILED, -3, -8, -10, -11, 0, -12345] {
            let outcome = mac_evaluation_failed(code, "Authentication failed.".into());
            assert_eq!(outcome, OsAuthOutcome::Failed("Authentication failed.".into()), "{code}");
        }
    }

    #[test]
    fn windows_without_hello_has_no_way_to_check() {
        assert_eq!(windows_availability(hello::AVAILABLE), None);
        for code in [hello::DEVICE_NOT_PRESENT, hello::NOT_CONFIGURED_FOR_USER, hello::DISABLED_BY_POLICY] {
            let outcome = windows_availability(code).expect("Hello is not there");
            assert!(is_no_way_to_check(&outcome), "{code}: {outcome:?}");
        }
    }

    /// Busy, and any answer this file does not know, leave a computer that
    /// may have Hello: ask again later.
    #[test]
    fn windows_hello_that_cannot_be_asked_right_now_is_still_a_check() {
        for code in [hello::DEVICE_BUSY, 5, 6, -1, 99] {
            let outcome = windows_availability(code).expect("Hello cannot be asked");
            assert!(is_could_not_ask(&outcome), "{code}: {outcome:?}");
        }
    }

    /// Hello said it was there before the prompt; an answer that says
    /// otherwise is not trusted to mean there is no check. A second try asks
    /// the availability again.
    #[test]
    fn what_a_windows_hello_prompt_answers() {
        assert_eq!(windows_verification(hello::VERIFIED), OsAuthOutcome::Verified);
        assert_eq!(windows_verification(hello::CANCELED), OsAuthOutcome::Cancelled);
        for code in [hello::DEVICE_NOT_PRESENT, hello::NOT_CONFIGURED_FOR_USER, hello::DISABLED_BY_POLICY] {
            let outcome = windows_verification(code);
            assert!(is_could_not_ask(&outcome), "{code}: {outcome:?}");
        }
        for code in [hello::DEVICE_BUSY, hello::RETRIES_EXHAUSTED, -1, 99] {
            let outcome = windows_verification(code);
            assert!(matches!(outcome, OsAuthOutcome::Failed(_)), "{code}: {outcome:?}");
        }
    }
}

/// The numbers above are the SDK's own. Each half runs on its platform.
#[cfg(test)]
mod sdk_codes_tests {
    #[cfg(target_os = "macos")]
    #[test]
    fn local_authentication_codes() {
        use super::la_error;
        use objc2_local_authentication::LAError;
        assert_eq!(LAError::AuthenticationFailed.0, la_error::AUTHENTICATION_FAILED);
        assert_eq!(LAError::UserCancel.0, la_error::USER_CANCEL);
        assert_eq!(LAError::SystemCancel.0, la_error::SYSTEM_CANCEL);
        assert_eq!(LAError::PasscodeNotSet.0, la_error::PASSCODE_NOT_SET);
        assert_eq!(LAError::AppCancel.0, la_error::APP_CANCEL);
        assert_eq!(LAError::NotInteractive.0, la_error::NOT_INTERACTIVE);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_hello_codes() {
        use super::hello;
        use windows::Security::Credentials::UI::{UserConsentVerificationResult as R, UserConsentVerifierAvailability as A};
        assert_eq!(A::Available.0, hello::AVAILABLE);
        assert_eq!(A::DeviceNotPresent.0, hello::DEVICE_NOT_PRESENT);
        assert_eq!(A::NotConfiguredForUser.0, hello::NOT_CONFIGURED_FOR_USER);
        assert_eq!(A::DisabledByPolicy.0, hello::DISABLED_BY_POLICY);
        assert_eq!(A::DeviceBusy.0, hello::DEVICE_BUSY);
        assert_eq!(R::Verified.0, hello::VERIFIED);
        assert_eq!(R::DeviceNotPresent.0, hello::DEVICE_NOT_PRESENT);
        assert_eq!(R::NotConfiguredForUser.0, hello::NOT_CONFIGURED_FOR_USER);
        assert_eq!(R::DisabledByPolicy.0, hello::DISABLED_BY_POLICY);
        assert_eq!(R::DeviceBusy.0, hello::DEVICE_BUSY);
        assert_eq!(R::RetriesExhausted.0, hello::RETRIES_EXHAUSTED);
        assert_eq!(R::Canceled.0, hello::CANCELED);
    }
}
