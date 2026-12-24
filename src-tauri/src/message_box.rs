//! The desktop app's own message boxes, for what `questions` asks when no
//! page shows it.
//! They do not stand in the way: over the main window while it is on screen,
//! above it whatever else is in front, without disabling it. A box that
//! comes by itself does not take the keyboard from someone typing; one that
//! answers the user does. While the window is away (minimized, in the tray)
//! a box that answers the user comes alone and in front, never unseen.
//!
//! On Windows the dialog plugin's boxes have no owner, so they could open
//! behind other windows and behind Dirac's own; with one, they would disable
//! the window. Here the box gets the main window as its owner after it is
//! made, which keeps it above that window and leaves the window enabled. On
//! Linux the plugin's box is modal to the whole app, which then drops what
//! is typed into it, and knows no window to stay with; here it stays with
//! the main window and is not modal. On macOS the plugin's alert floats
//! above every window without disabling any, and is kept.

use tauri::AppHandle;

use crate::desktop;

pub(crate) struct Question {
    pub(crate) title: String,
    pub(crate) message: String,
    pub(crate) warning: bool,
    /// Its buttons, the default first; none for OK alone.
    pub(crate) buttons: Vec<String>,
    /// The number `questions` gave it, by which [`raise`] and [`dismiss`]
    /// find its box.
    #[cfg_attr(target_os = "macos", allow(dead_code))]
    pub(crate) id: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Manner {
    /// Over the main window, which is on screen; with the keyboard only
    /// when the user asked.
    Over { take_focus: bool },
    /// Alone and in front: the user asked while the window is away.
    InFront,
}

/// Shows it and waits until it is closed: the button pressed, by its place
/// in `buttons` (OK is 0), or none when it was closed otherwise.
pub(crate) async fn ask(app: &AppHandle, question: Question, manner: Manner) -> Option<usize> {
    #[cfg(windows)]
    {
        let owner = match manner {
            Manner::Over { .. } => desktop::main_window_handle(app),
            Manner::InFront => None,
        };
        let take_focus = manner != Manner::Over { take_focus: false };
        tauri::async_runtime::spawn_blocking(move || win::run(&question, owner, take_focus))
            .await
            .ok()
            .flatten()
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
            gtk_box::show(parent, question, manner, done);
        });
        if shown.is_err() {
            return None;
        }
        answer.await.ok().flatten()
    }
    #[cfg(target_os = "macos")]
    {
        use tauri_plugin_dialog::{
            DialogExt, MessageDialogButtons, MessageDialogKind, MessageDialogResult,
        };
        let _ = manner;
        let buttons = question.buttons;
        let mut dialog = app
            .dialog()
            .message(question.message)
            .title(question.title)
            .kind(if question.warning {
                MessageDialogKind::Warning
            } else {
                MessageDialogKind::Info
            });
        dialog = match buttons.as_slice() {
            [] => dialog,
            [ok] => dialog.buttons(MessageDialogButtons::OkCustom(ok.clone())),
            [yes, no] => dialog.buttons(MessageDialogButtons::OkCancelCustom(
                yes.clone(),
                no.clone(),
            )),
            [yes, no, cancel, ..] => dialog.buttons(MessageDialogButtons::YesNoCancelCustom(
                yes.clone(),
                no.clone(),
                cancel.clone(),
            )),
        };
        let result =
            tauri::async_runtime::spawn_blocking(move || dialog.blocking_show_with_result())
                .await
                .ok()?;
        match result {
            MessageDialogResult::Custom(label) => buttons.iter().position(|one| *one == label),
            MessageDialogResult::Ok | MessageDialogResult::Yes => Some(0),
            MessageDialogResult::No if buttons.len() > 1 => Some(1),
            _ => None,
        }
    }
}

/// [`ask`] for a box that answers what the user just did: over the window,
/// with the keyboard, while the window is on screen; alone and in front
/// while it is away.
pub(crate) async fn ask_user(app: &AppHandle, question: Question) -> Option<usize> {
    let manner = if desktop::main_window_on_screen(app) {
        Manner::Over { take_focus: true }
    } else {
        Manner::InFront
    };
    ask(app, question, manner).await
}

/// Closes what is open without an answer. It stays on macOS, where its
/// answer then counts for nothing.
pub(crate) fn dismiss(app: &AppHandle, id: u64) {
    #[cfg(windows)]
    {
        let _ = app;
        win::dismiss(id);
    }
    #[cfg(target_os = "linux")]
    {
        let _ = app.run_on_main_thread(move || gtk_box::dismiss(id));
    }
    #[cfg(target_os = "macos")]
    let _ = (app, id);
}

/// Brings what is open to the front: the user chose the menu item. Its
/// callers hold locks the main thread takes, too: what waits for that thread,
/// as every look at a window does, is left to it.
pub(crate) fn raise(app: &AppHandle, id: u64) {
    let raised_by = app.clone();
    let _ = app.run_on_main_thread(move || {
        #[cfg(windows)]
        {
            if win::owned(id) {
                surface(&raised_by);
            }
            win::raise(id);
        }
        #[cfg(target_os = "linux")]
        {
            if !desktop::main_window_on_screen(&raised_by) && gtk_box::owned(id) {
                surface(&raised_by);
                // The window comes up through the event loop, after this:
                // the box goes above it once it has.
                gtk::glib::timeout_add_local_once(
                    std::time::Duration::from_millis(200),
                    move || gtk_box::raise(id),
                );
            } else {
                gtk_box::raise(id);
            }
        }
        #[cfg(target_os = "macos")]
        {
            let _ = id;
            surface(&raised_by);
        }
    });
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
        sync::{Mutex, MutexGuard, PoisonError},
    };

    use windows::{
        core::{HRESULT, PCWSTR},
        Win32::{
            Foundation::{HWND, LPARAM, LRESULT, RECT, S_OK, WPARAM},
            System::Threading::{AttachThreadInput, GetCurrentThreadId},
            UI::{
                Controls::{
                    TaskDialogIndirect, TASKDIALOGCONFIG, TASKDIALOGCONFIG_0, TASKDIALOG_BUTTON,
                    TASKDIALOG_NOTIFICATIONS, TDCBF_OK_BUTTON, TDF_ALLOW_DIALOG_CANCELLATION,
                    TDF_CALLBACK_TIMER, TDF_SIZE_TO_CONTENT, TDN_CREATED, TDN_DESTROYED, TDN_TIMER,
                    TD_INFORMATION_ICON, TD_WARNING_ICON,
                },
                WindowsAndMessaging::{
                    CallNextHookEx, GetForegroundWindow, GetWindow, GetWindowLongPtrW,
                    GetWindowRect, GetWindowThreadProcessId, IsIconic, PostMessageW,
                    SetForegroundWindow, SetWindowLongPtrW, SetWindowPos, SetWindowsHookExW,
                    UnhookWindowsHookEx, GWLP_HWNDPARENT, GWL_EXSTYLE, GW_HWNDPREV, GW_OWNER,
                    HCBT_ACTIVATE, HWND_TOP, IDOK, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
                    SWP_NOZORDER, WH_CBT, WM_CLOSE, WS_EX_APPWINDOW,
                },
            },
        },
    };

    use super::Question;

    /// The first button's ID; the others follow.
    const FIRST: i32 = 100;

    /// The boxes that are open, by their questions.
    static OPEN: Mutex<Vec<(u64, isize)>> = Mutex::new(Vec::new());

    fn open() -> MutexGuard<'static, Vec<(u64, isize)>> {
        OPEN.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn box_of(id: u64) -> Option<HWND> {
        open()
            .iter()
            .find(|(one, _)| *one == id)
            .map(|(_, window)| handle(*window))
    }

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
        /// The question of the box shown on this thread.
        static ID: Cell<u64> = const { Cell::new(0) };
    }

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn handle(window: isize) -> HWND {
        HWND(window as _)
    }

    pub(super) fn run(
        question: &Question,
        owner: Option<isize>,
        take_focus: bool,
    ) -> Option<usize> {
        let title = wide(&question.title);
        let message = wide(&question.message);
        let labels: Vec<Vec<u16>> = question.buttons.iter().map(|one| wide(one)).collect();
        let buttons: Vec<TASKDIALOG_BUTTON> = labels
            .iter()
            .zip(FIRST..)
            .map(|(label, id)| TASKDIALOG_BUTTON {
                nButtonID: id,
                pszButtonText: PCWSTR(label.as_ptr()),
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
            nDefaultButton: if buttons.is_empty() { IDOK.0 } else { FIRST },
            pfCallback: Some(notified),
            ..Default::default()
        };

        OWNER.set(owner.unwrap_or(0));
        QUIET.set(!take_focus);
        IN_FRONT.set(take_focus && owner.is_none());
        ID.set(question.id);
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
                .inspect_err(|err| eprintln!("failed to keep the box quiet: {err}"))
                .ok()
        };
        let mut pressed = 0;
        let shown = unsafe { TaskDialogIndirect(&config, Some(&mut pressed), None, None) };
        stop_sharing();
        if let Some(hook) = hook {
            let _ = unsafe { UnhookWindowsHookEx(hook) };
        }
        open().retain(|(id, _)| *id != question.id);
        if let Err(err) = shown {
            eprintln!("failed to show the box: {err}");
            return None;
        }
        if buttons.is_empty() {
            return (pressed == IDOK.0).then_some(0);
        }
        usize::try_from(pressed - FIRST)
            .ok()
            .filter(|at| *at < buttons.len())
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
                open().push((ID.get(), window.0 as isize));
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
            TDN_DESTROYED => open().retain(|(id, _)| *id != ID.get()),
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

    pub(super) fn dismiss(id: u64) {
        if let Some(window) = box_of(id) {
            let _ = unsafe { PostMessageW(Some(window), WM_CLOSE, WPARAM(0), LPARAM(0)) };
        }
    }

    /// Whether the open box has the main window as its owner.
    pub(super) fn owned(id: u64) -> bool {
        box_of(id).is_some_and(|window| {
            unsafe { GetWindow(window, GW_OWNER) }.is_ok_and(|owner| !owner.is_invalid())
        })
    }

    pub(super) fn raise(id: u64) {
        if let Some(window) = box_of(id) {
            let _ = unsafe { SetForegroundWindow(window) };
        }
    }
}

#[cfg(target_os = "linux")]
mod gtk_box {
    use std::cell::{Cell, RefCell};

    use gtk::prelude::*;

    use super::{Manner, Question};

    thread_local! {
        /// The boxes that are open, by their questions, and whether each
        /// has an owner.
        static OPEN: RefCell<Vec<(u64, gtk::MessageDialog, bool)>> =
            const { RefCell::new(Vec::new()) };
    }

    fn box_of(id: u64) -> Option<(gtk::MessageDialog, bool)> {
        OPEN.with(|open| {
            open.borrow()
                .iter()
                .find(|(one, ..)| *one == id)
                .map(|(_, dialog, owned)| (dialog.clone(), *owned))
        })
    }

    pub(super) fn show(
        parent: Option<gtk::ApplicationWindow>,
        question: Question,
        manner: Manner,
        done: tokio::sync::oneshot::Sender<Option<usize>>,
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
        let ok = ["OK".to_owned()];
        let labels = if question.buttons.is_empty() {
            &ok[..]
        } else {
            &question.buttons[..]
        };
        for (at, label) in (0u16..).zip(labels) {
            dialog.add_button(label, gtk::ResponseType::Other(at));
        }
        dialog.set_default_response(gtk::ResponseType::Other(0));
        dialog.set_modal(false);
        let take_focus = manner != Manner::Over { take_focus: false };
        dialog.set_focus_on_map(take_focus);
        let done = Cell::new(Some(done));
        let id = question.id;
        dialog.connect_response(move |dialog, response| {
            if let Some(done) = done.take() {
                let pressed = match response {
                    gtk::ResponseType::Other(at) => Some(usize::from(at)),
                    _ => None,
                };
                let _ = done.send(pressed);
            }
            OPEN.with(|open| open.borrow_mut().retain(|(one, ..)| *one != id));
            unsafe { dialog.destroy() };
        });
        dialog.show_all();
        if take_focus {
            dialog.present();
        }
        OPEN.with(|open| open.borrow_mut().push((id, dialog, owned)));
    }

    pub(super) fn dismiss(id: u64) {
        // Its answer takes it out of `OPEN`.
        if let Some((dialog, _)) = box_of(id) {
            dialog.response(gtk::ResponseType::DeleteEvent);
        }
    }

    pub(super) fn owned(id: u64) -> bool {
        box_of(id).is_some_and(|(_, owned)| owned)
    }

    pub(super) fn raise(id: u64) {
        if let Some((dialog, _)) = box_of(id) {
            dialog.present();
        }
    }
}
