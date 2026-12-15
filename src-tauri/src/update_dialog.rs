//! The questions and answers about updates. They do not stand in the way:
//! over the main window while it is on screen, above it whatever else is in
//! front, without disabling it, and without taking the keyboard from someone
//! typing there unless they asked. Alone and in front when the user asked
//! while the window is away.
//!
//! On Windows the dialog plugin's boxes have no owner, so they could open
//! behind other windows and behind Dirac's own; with one, they would disable
//! the window. Here the box gets the main window as its owner after it is
//! made, which keeps it above that window and leaves the window enabled. On
//! Linux the plugin's box is modal to the whole app and knows no window to
//! stay with; here it stays with the main window and is not modal. On macOS
//! the plugin's alert floats above every window without disabling any, and
//! is kept.

use tauri::AppHandle;

use crate::desktop;

pub(crate) struct Question {
    pub(crate) title: String,
    pub(crate) message: String,
    pub(crate) warning: bool,
    /// The buttons that take it and that leave it, or OK alone.
    pub(crate) choice: Option<(String, String)>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Manner {
    /// Over the main window, which is on screen; with the keyboard only
    /// when the user asked.
    Over { take_focus: bool },
    /// Alone and in front: the user asked while the window is away.
    InFront,
}

/// Shows it and waits until it is closed: whether it was taken.
pub(crate) async fn ask(app: &AppHandle, question: Question, manner: Manner) -> bool {
    #[cfg(windows)]
    {
        let owner = match manner {
            Manner::Over { .. } => desktop::main_window_handle(app),
            Manner::InFront => None,
        };
        let take_focus = manner != Manner::Over { take_focus: false };
        tauri::async_runtime::spawn_blocking(move || win::run(&question, owner, take_focus))
            .await
            .unwrap_or(false)
    }
    #[cfg(target_os = "linux")]
    {
        let (done, answer) = tokio::sync::oneshot::channel();
        let shown_by = app.clone();
        let shown = app.run_on_main_thread(move || {
            let parent = match manner {
                Manner::Over { .. } => desktop::main_gtk_window(&shown_by),
                Manner::InFront => None,
            };
            gtk_box::show(parent, &question, manner, done);
        });
        if shown.is_err() {
            return false;
        }
        answer.await.unwrap_or(false)
    }
    #[cfg(target_os = "macos")]
    {
        use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
        let _ = manner;
        let mut dialog = app
            .dialog()
            .message(question.message)
            .title(question.title)
            .kind(if question.warning {
                MessageDialogKind::Warning
            } else {
                MessageDialogKind::Info
            });
        if let Some((yes, no)) = question.choice {
            dialog = dialog.buttons(MessageDialogButtons::OkCancelCustom(yes, no));
        }
        tauri::async_runtime::spawn_blocking(move || dialog.blocking_show())
            .await
            .unwrap_or(false)
    }
}

/// The question that is open says this now. Where it cannot be changed (on
/// macOS), what is taken is what the app knows last.
pub(crate) fn retell(app: &AppHandle, message: String) {
    #[cfg(windows)]
    {
        let _ = app;
        win::retell(&message);
    }
    #[cfg(target_os = "linux")]
    {
        let _ = app.run_on_main_thread(move || gtk_box::retell(&message));
    }
    #[cfg(target_os = "macos")]
    {
        let _ = (app, message);
    }
}

/// Brings what is open to the front: the user chose the menu item.
pub(crate) fn raise(app: &AppHandle) {
    #[cfg(windows)]
    {
        if win::owned() {
            surface(app);
        }
        win::raise();
    }
    #[cfg(target_os = "linux")]
    {
        let raised_by = app.clone();
        let away = !desktop::main_window_on_screen(app);
        let _ = app.run_on_main_thread(move || {
            if away && gtk_box::owned() {
                surface(&raised_by);
                // The window comes up through the event loop, after this:
                // the box goes above it once it has.
                gtk::glib::timeout_add_local_once(
                    std::time::Duration::from_millis(200),
                    gtk_box::raise,
                );
            } else {
                gtk_box::raise();
            }
        });
    }
    #[cfg(target_os = "macos")]
    surface(app);
}

fn surface(app: &AppHandle) {
    if let Err(err) = desktop::surface_main_window(app) {
        eprintln!("failed to bring the main window to the front: {err}");
    }
}

#[cfg(windows)]
mod win {
    use std::{
        cell::Cell,
        sync::atomic::{AtomicIsize, Ordering},
    };

    use windows::{
        core::{HRESULT, PCWSTR},
        Win32::{
            Foundation::{HWND, LPARAM, LRESULT, RECT, S_OK, WPARAM},
            System::Threading::{AttachThreadInput, GetCurrentThreadId},
            UI::{
                Controls::{
                    TaskDialogIndirect, TASKDIALOGCONFIG, TASKDIALOGCONFIG_0, TASKDIALOG_BUTTON,
                    TASKDIALOG_NOTIFICATIONS, TDCBF_OK_BUTTON, TDE_CONTENT,
                    TDF_ALLOW_DIALOG_CANCELLATION, TDF_CALLBACK_TIMER, TDF_SIZE_TO_CONTENT,
                    TDM_SET_ELEMENT_TEXT, TDN_CREATED, TDN_DESTROYED, TDN_TIMER,
                    TD_INFORMATION_ICON, TD_WARNING_ICON,
                },
                WindowsAndMessaging::{
                    CallNextHookEx, GetForegroundWindow, GetWindow, GetWindowLongPtrW,
                    GetWindowRect, GetWindowThreadProcessId, IsIconic, SendMessageW,
                    SetForegroundWindow, SetWindowLongPtrW, SetWindowPos, SetWindowsHookExW,
                    UnhookWindowsHookEx, GWLP_HWNDPARENT, GWL_EXSTYLE, GW_HWNDPREV, GW_OWNER,
                    HCBT_ACTIVATE, HWND_TOP, IDOK, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
                    SWP_NOZORDER, WH_CBT, WS_EX_APPWINDOW,
                },
            },
        },
    };

    use super::Question;

    const TAKE: i32 = 100;
    const LEAVE: i32 = 101;

    /// The box that is open; 0 when none is.
    static OPEN: AtomicIsize = AtomicIsize::new(0);

    thread_local! {
        /// The main window, for the box shown on this thread.
        static OWNER: Cell<isize> = const { Cell::new(0) };
        /// The box must not be activated: it is just being shown.
        static QUIET: Cell<bool> = const { Cell::new(false) };
        /// Whether it is to be brought to the front once shown.
        static IN_FRONT: Cell<bool> = const { Cell::new(false) };
        /// The main window's thread, whose input this thread shares while
        /// the box is being shown; 0 when it does not.
        static SHARING: Cell<u32> = const { Cell::new(0) };
    }

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn handle(window: isize) -> HWND {
        HWND(window as _)
    }

    pub(super) fn run(question: &Question, owner: Option<isize>, take_focus: bool) -> bool {
        let title = wide(&question.title);
        let message = wide(&question.message);
        let labels = question
            .choice
            .as_ref()
            .map(|(take, leave)| (wide(take), wide(leave)));
        let buttons: Vec<TASKDIALOG_BUTTON> = labels
            .iter()
            .flat_map(|(take, leave)| {
                [
                    TASKDIALOG_BUTTON {
                        nButtonID: TAKE,
                        pszButtonText: PCWSTR(take.as_ptr()),
                    },
                    TASKDIALOG_BUTTON {
                        nButtonID: LEAVE,
                        pszButtonText: PCWSTR(leave.as_ptr()),
                    },
                ]
            })
            .collect();
        let config = TASKDIALOGCONFIG {
            cbSize: size_of::<TASKDIALOGCONFIG>() as u32,
            dwFlags: TDF_ALLOW_DIALOG_CANCELLATION | TDF_SIZE_TO_CONTENT | TDF_CALLBACK_TIMER,
            dwCommonButtons: if buttons.is_empty() {
                TDCBF_OK_BUTTON
            } else {
                Default::default()
            },
            pszWindowTitle: PCWSTR(title.as_ptr()),
            Anonymous1: TASKDIALOGCONFIG_0 {
                pszMainIcon: if question.warning {
                    TD_WARNING_ICON
                } else {
                    TD_INFORMATION_ICON
                },
            },
            pszContent: PCWSTR(message.as_ptr()),
            cButtons: buttons.len() as u32,
            pButtons: buttons.as_ptr(),
            nDefaultButton: if buttons.is_empty() { IDOK.0 } else { TAKE },
            pfCallback: Some(notified),
            ..Default::default()
        };

        OWNER.set(owner.unwrap_or(0));
        QUIET.set(!take_focus);
        IN_FRONT.set(take_focus && owner.is_none());
        // A box that must not take the keyboard is kept from being
        // activated as it is shown (a hook on this thread, the box's). Alone,
        // that left no window active at all, Windows having handed the
        // foreground to this thread first: sharing the main window's input
        // meanwhile leaves it with the window, and with the keyboard.
        let hook = if take_focus {
            None
        } else {
            if let Some(owner) = owner {
                let thread = unsafe { GetWindowThreadProcessId(handle(owner), None) };
                if thread != 0
                    && unsafe { AttachThreadInput(GetCurrentThreadId(), thread, true) }.as_bool()
                {
                    SHARING.set(thread);
                }
            }
            unsafe { SetWindowsHookExW(WH_CBT, Some(activation), None, GetCurrentThreadId()) }
                .inspect_err(|err| eprintln!("failed to keep the update box quiet: {err}"))
                .ok()
        };
        let mut pressed = 0;
        let shown = unsafe { TaskDialogIndirect(&config, Some(&mut pressed), None, None) };
        stop_sharing();
        if let Some(hook) = hook {
            let _ = unsafe { UnhookWindowsHookEx(hook) };
        }
        OPEN.store(0, Ordering::SeqCst);
        if let Err(err) = shown {
            eprintln!("failed to show the update box: {err}");
            return false;
        }
        pressed == TAKE || (buttons.is_empty() && pressed == IDOK.0)
    }

    unsafe extern "system" fn notified(
        window: HWND,
        notification: TASKDIALOG_NOTIFICATIONS,
        _: WPARAM,
        _: LPARAM,
        _: isize,
    ) -> HRESULT {
        match notification {
            // Made, not shown yet.
            TDN_CREATED => {
                OPEN.store(window.0 as isize, Ordering::SeqCst);
                let owner = OWNER.get();
                if owner != 0 {
                    unsafe { own(window, handle(owner)) };
                }
            }
            // Every 200 ms, the first time once the box is on screen.
            TDN_TIMER => {
                stop_sharing();
                QUIET.set(false);
                let owner = OWNER.get();
                if owner != 0 {
                    unsafe { keep_above(window, handle(owner)) };
                }
                if IN_FRONT.replace(false) && unsafe { GetForegroundWindow() } != window {
                    let _ = unsafe { SetForegroundWindow(window) };
                }
            }
            TDN_DESTROYED => OPEN.store(0, Ordering::SeqCst),
            _ => {}
        }
        S_OK
    }

    /// Puts the box right above its owner when it is not above it. Windows
    /// keeps an owned window above its owner as the owner moves, but a box
    /// shown without being activated while the window came to the front
    /// was seen below it.
    unsafe fn keep_above(window: HWND, owner: HWND) {
        unsafe {
            if IsIconic(owner).as_bool() {
                return;
            }
            let mut above = GetWindow(owner, GW_HWNDPREV).ok();
            while let Some(one) = above.filter(|one| !one.is_invalid()) {
                if one == window {
                    return;
                }
                above = GetWindow(one, GW_HWNDPREV).ok();
            }
            let after = GetWindow(owner, GW_HWNDPREV)
                .ok()
                .filter(|one| !one.is_invalid())
                .unwrap_or(HWND_TOP);
            let _ = SetWindowPos(
                window,
                Some(after),
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
            );
        }
    }

    fn stop_sharing() {
        let thread = SHARING.replace(0);
        if thread != 0 {
            let _ = unsafe { AttachThreadInput(GetCurrentThreadId(), thread, false) };
        }
    }

    /// Gives the box an owner, which keeps it above that window and out of
    /// the taskbar. Unlike a box made with that owner, this does not
    /// disable the window. Placed in the middle of the window, as one made
    /// with it is.
    unsafe fn own(window: HWND, owner: HWND) {
        unsafe {
            SetWindowLongPtrW(window, GWLP_HWNDPARENT, owner.0 as isize);
            let style = GetWindowLongPtrW(window, GWL_EXSTYLE);
            SetWindowLongPtrW(window, GWL_EXSTYLE, style & !(WS_EX_APPWINDOW.0 as isize));
            let (mut inner, mut outer) = (RECT::default(), RECT::default());
            if GetWindowRect(window, &mut inner).is_ok() && GetWindowRect(owner, &mut outer).is_ok()
            {
                let x = outer.left + (outer.right - outer.left - (inner.right - inner.left)) / 2;
                let y = outer.top + (outer.bottom - outer.top - (inner.bottom - inner.top)) / 2;
                let _ = SetWindowPos(
                    window,
                    None,
                    x.max(outer.left),
                    y.max(outer.top),
                    0,
                    0,
                    SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
                );
            }
        }
    }

    /// Keeps the box from being activated as it is shown, so that the
    /// keyboard stays where it is; a click on it activates it after that.
    unsafe extern "system" fn activation(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if code >= 0 && code as u32 == HCBT_ACTIVATE && QUIET.get() {
            return LRESULT(1);
        }
        unsafe { CallNextHookEx(None, code, wparam, lparam) }
    }

    pub(super) fn retell(message: &str) {
        let open = OPEN.load(Ordering::SeqCst);
        if open == 0 {
            return;
        }
        let message = wide(message);
        unsafe {
            SendMessageW(
                handle(open),
                TDM_SET_ELEMENT_TEXT.0 as u32,
                Some(WPARAM(TDE_CONTENT.0 as usize)),
                Some(LPARAM(message.as_ptr() as isize)),
            );
        }
    }

    /// Whether the open box has the main window as its owner.
    pub(super) fn owned() -> bool {
        let open = OPEN.load(Ordering::SeqCst);
        open != 0
            && unsafe { GetWindow(handle(open), GW_OWNER) }.is_ok_and(|owner| !owner.is_invalid())
    }

    pub(super) fn raise() {
        let open = OPEN.load(Ordering::SeqCst);
        if open != 0 {
            let _ = unsafe { SetForegroundWindow(handle(open)) };
        }
    }
}

#[cfg(target_os = "linux")]
mod gtk_box {
    use std::cell::{Cell, RefCell};

    use gtk::prelude::*;

    use super::{Manner, Question};

    thread_local! {
        static OPEN: RefCell<Option<(gtk::MessageDialog, bool)>> = const { RefCell::new(None) };
    }

    pub(super) fn show(
        parent: Option<gtk::ApplicationWindow>,
        question: &Question,
        manner: Manner,
        done: tokio::sync::oneshot::Sender<bool>,
    ) {
        let owned = parent.is_some();
        let dialog = gtk::MessageDialog::new(
            parent.as_ref(),
            gtk::DialogFlags::DESTROY_WITH_PARENT,
            if question.warning {
                gtk::MessageType::Warning
            } else {
                gtk::MessageType::Info
            },
            gtk::ButtonsType::None,
            &question.title,
        );
        dialog.set_title(&question.title);
        dialog.set_secondary_text(Some(&question.message));
        match &question.choice {
            Some((take, leave)) => {
                dialog.add_button(take, gtk::ResponseType::Ok);
                dialog.add_button(leave, gtk::ResponseType::Cancel);
            }
            None => {
                dialog.add_button("OK", gtk::ResponseType::Ok);
            }
        }
        dialog.set_default_response(gtk::ResponseType::Ok);
        dialog.set_modal(false);
        let take_focus = manner != Manner::Over { take_focus: false };
        dialog.set_focus_on_map(take_focus);
        let done = Cell::new(Some(done));
        dialog.connect_response(move |dialog, response| {
            if let Some(done) = done.take() {
                let _ = done.send(response == gtk::ResponseType::Ok);
            }
            OPEN.with(|open| open.borrow_mut().take());
            unsafe { dialog.destroy() };
        });
        dialog.show_all();
        if take_focus {
            dialog.present();
        }
        OPEN.with(|open| *open.borrow_mut() = Some((dialog, owned)));
    }

    pub(super) fn retell(message: &str) {
        OPEN.with(|open| {
            if let Some((dialog, _)) = &*open.borrow() {
                dialog.set_secondary_text(Some(message));
            }
        });
    }

    pub(super) fn owned() -> bool {
        OPEN.with(|open| open.borrow().as_ref().is_some_and(|(_, owned)| *owned))
    }

    pub(super) fn raise() {
        OPEN.with(|open| {
            if let Some((dialog, _)) = &*open.borrow() {
                dialog.present();
            }
        });
    }
}
