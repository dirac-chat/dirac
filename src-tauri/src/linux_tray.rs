//! Whether this desktop shows the app's tray icon (Linux). The icon is put
//! out whether anything takes it or not: GNOME shows it only with an
//! extension, and a panel may have no place for it. A window hidden to a
//! tray that nobody sees would have no way back but starting the app again.
//!
//! The icon goes to the desktop's `StatusNotifierWatcher`, which says whether
//! a panel (a "host") shows what it holds. Where no watcher runs, the
//! indicator library puts out an icon of the older kind, which X11 panels
//! embed.

use std::{ffi::CString, sync::OnceLock, time::Duration};

const WATCHER: &str = "org.kde.StatusNotifierWatcher";
/// How long the watcher may take. A desktop that does not answer brings no
/// window back either.
const DEADLINE: Duration = Duration::from_secs(2);

/// Whether the app's windows are X11's, where an icon of the older kind can
/// be embedded.
static ON_X11: OnceLock<bool> = OnceLock::new();

/// Notes what the app runs on. On the main thread, once GTK is up.
pub fn prepare() {
    use gtk::prelude::ObjectExt;
    let display = gtk::gdk::Display::default();
    let _ = ON_X11.set(display.is_some_and(|display| display.type_().name() == "GdkX11Display"));
}

/// Whether the tray icon can be seen now.
pub async fn shown() -> bool {
    let look = async {
        let bus = zbus::Connection::session().await?;
        Ok::<_, zbus::Error>(match host(&bus).await {
            Some(shown) => shown,
            None => {
                ON_X11.get() == Some(&true)
                    && tauri::async_runtime::spawn_blocking(older_tray)
                        .await
                        .unwrap_or(false)
            }
        })
    };
    matches!(tokio::time::timeout(DEADLINE, look).await, Ok(Ok(true)))
}

/// Whether a panel shows what the desktop's watcher holds; nothing where no
/// watcher runs. One that does not say is a panel of a kind.
async fn host(bus: &zbus::Connection) -> Option<bool> {
    let property = bus
        .call_method(
            Some(WATCHER),
            "/StatusNotifierWatcher",
            Some("org.freedesktop.DBus.Properties"),
            "Get",
            &(WATCHER, "IsStatusNotifierHostRegistered"),
        )
        .await;
    match property {
        Ok(reply) => {
            let value = reply.body().deserialize::<zbus::zvariant::OwnedValue>();
            Some(value.is_ok_and(|value| bool::try_from(value).unwrap_or(true)))
        }
        Err(zbus::Error::FDO(why)) => {
            use zbus::fdo::Error::{NameHasNoOwner, NoReply, ServiceUnknown};
            let none = matches!(*why, ServiceUnknown(_) | NameHasNoOwner(_) | NoReply(_));
            (!none).then_some(true)
        }
        Err(zbus::Error::MethodError(..)) => Some(true),
        Err(_) => None,
    }
}

/// Whether an X11 panel embeds icons of the older kind: it holds the
/// selection the system tray protocol names for its screen.
fn older_tray() -> bool {
    let Ok(x) = x11_dl::xlib::Xlib::open() else {
        return false;
    };
    // SAFETY: plain Xlib calls on a connection of their own, closed after.
    unsafe {
        let display = (x.XOpenDisplay)(std::ptr::null());
        if display.is_null() {
            return false;
        }
        let name = format!("_NET_SYSTEM_TRAY_S{}", (x.XDefaultScreen)(display));
        let name = CString::new(name).unwrap_or_default();
        let selection = (x.XInternAtom)(display, name.as_ptr(), 0);
        let owner = (x.XGetSelectionOwner)(display, selection);
        (x.XCloseDisplay)(display);
        owner != 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_bus::TestBus;
    use futures_util::StreamExt;

    /// What `app` finds where the watcher `desktop` answers one question,
    /// with `says` or that it has no answer.
    async fn found(
        app: &zbus::Connection,
        desktop: &zbus::Connection,
        says: Option<bool>,
    ) -> Option<bool> {
        let mut calls = zbus::MessageStream::from(desktop);
        let answer = async {
            while let Some(Ok(call)) = calls.next().await {
                let header = call.header();
                if header.member().is_none_or(|member| member != "Get") {
                    continue;
                }
                let told = match says {
                    Some(shown) => {
                        let shown = zbus::zvariant::Value::from(shown);
                        desktop.reply(&header, &(shown,)).await
                    }
                    None => {
                        let name = "org.freedesktop.DBus.Error.InvalidArgs";
                        desktop.reply_error(&header, name, &("no such",)).await
                    }
                };
                return told.unwrap();
            }
        };
        futures_util::join!(host(app), answer).0
    }

    #[test]
    fn the_icon_is_shown_only_where_a_panel_shows_it() {
        let Some(bus) = TestBus::start() else {
            println!("skipped: there is no dbus-daemon");
            return;
        };
        tauri::async_runtime::block_on(async {
            let app = bus.connect().await.unwrap();
            assert_eq!(host(&app).await, None);
            let desktop = bus.connect().await.unwrap();
            desktop.request_name(WATCHER).await.unwrap();
            assert_eq!(found(&app, &desktop, Some(false)).await, Some(false));
            assert_eq!(found(&app, &desktop, Some(true)).await, Some(true));
            // One that is there and does not say.
            assert_eq!(found(&app, &desktop, None).await, Some(true));
        });
    }
}
