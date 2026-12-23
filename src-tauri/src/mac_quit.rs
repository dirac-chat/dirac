//! Quit from the Dock, and the end of the session (macOS). Both ask the app
//! to end through its delegate, which is the windowing library's and has no
//! say of its own: the app would end where it stands, also while a message is
//! being prepared. The shell adds the method that is asked first, and asks
//! the user as its own Quit does.
//!
//! Checked by type, and in its test by calling the method: no Mac runs the
//! suites.

use std::sync::OnceLock;

use objc2::{
    ffi, msg_send,
    runtime::{AnyClass, AnyObject, Imp, Sel},
    sel,
};
use tauri::AppHandle;

/// `NSTerminateCancel` and `NSTerminateNow`.
const CANCEL: usize = 0;
const NOW: usize = 1;

/// Whether the app is to stay for now.
type Hold = Box<dyn Fn() -> bool + Send + Sync>;
static HOLD: OnceLock<Hold> = OnceLock::new();

/// Has every end the system asks for go by `desktop::hold_exit_request`. On
/// the main thread, once the app runs.
pub fn ask_first(app: &AppHandle) {
    let app = app.clone();
    let _ = HOLD.set(Box::new(move || crate::desktop::hold_exit_request(&app)));
    // SAFETY: the app and its delegate live until the process ends, and this
    // is the main thread.
    let added = unsafe {
        let running: *mut AnyObject = msg_send![objc2::class!(NSApplication), sharedApplication];
        running.as_ref().is_some_and(|running| {
            let delegate: *mut AnyObject = msg_send![running, delegate];
            !delegate.is_null() && add_to(ffi::object_getClass(delegate) as *mut AnyClass)
        })
    };
    if !added {
        eprintln!("Quit from the Dock will not ask about a message being sent");
    }
}

/// Adds the method to the delegate's `class`, unless it has one.
///
/// # Safety
///
/// `class` is a class of the Objective-C runtime.
unsafe fn add_to(class: *mut AnyClass) -> bool {
    // An unsigned long for the reply: self, the selector and the app.
    let types = c"Q@:@";
    unsafe {
        ffi::class_addMethod(
            class,
            sel!(applicationShouldTerminate:),
            std::mem::transmute::<
                unsafe extern "C-unwind" fn(&AnyObject, Sel, *mut AnyObject) -> usize,
                Imp,
            >(should_terminate),
            types.as_ptr(),
        )
    }
    .as_bool()
}

unsafe extern "C-unwind" fn should_terminate(_: &AnyObject, _: Sel, _: *mut AnyObject) -> usize {
    if HOLD.get().is_some_and(|hold| hold()) {
        CANCEL
    } else {
        NOW
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use objc2::{define_class, rc::Retained, runtime::NSObject, AnyThread, ClassType};
    use std::sync::atomic::{AtomicBool, Ordering};

    define_class!(
        // SAFETY: NSObject asks nothing of its subclasses, and this one has
        // no `Drop`.
        #[unsafe(super(NSObject))]
        #[name = "DiracTestAppDelegate"]
        struct Delegate;
    );

    #[test]
    fn the_app_ends_for_the_system_only_when_nothing_holds_it() {
        static HELD: AtomicBool = AtomicBool::new(true);
        let _ = HOLD.set(Box::new(|| HELD.load(Ordering::SeqCst)));
        // SAFETY: the class and its object live through the test, and the
        // method takes any object or none.
        unsafe {
            let class = Delegate::class() as *const AnyClass as *mut AnyClass;
            assert!(add_to(class));
            // Never in the place of one that is there.
            assert!(!add_to(class));
            let delegate: Retained<Delegate> = msg_send![Delegate::alloc(), init];
            let nobody: *mut AnyObject = std::ptr::null_mut();
            let answer = || -> usize { msg_send![&*delegate, applicationShouldTerminate: nobody] };
            assert_eq!(answer(), CANCEL);
            HELD.store(false, Ordering::SeqCst);
            assert_eq!(answer(), NOW);
        }
    }
}
