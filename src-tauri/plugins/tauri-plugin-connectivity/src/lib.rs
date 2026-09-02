use tauri::{
    plugin::{Builder, TauriPlugin},
    Manager, Runtime,
};

pub use models::*;

#[cfg(desktop)]
mod desktop;
#[cfg(mobile)]
mod mobile;

mod commands;
mod error;
mod models;

pub use error::{Error, Result};

#[cfg(desktop)]
use desktop::Connectivity;
#[cfg(mobile)]
use mobile::Connectivity;

/// Extensions to [`tauri::App`], [`tauri::AppHandle`] and [`tauri::Window`] to
/// access the connectivity APIs.
pub trait ConnectivityExt<R: Runtime> {
    fn connectivity(&self) -> &Connectivity<R>;
}

impl<R: Runtime, T: Manager<R>> crate::ConnectivityExt<R> for T {
    /// Get the `Connectivity` handler.
    fn connectivity(&self) -> &Connectivity<R> {
        self.state::<Connectivity<R>>().inner()
    }
}

/// Initialize the plugin.
///
/// Exposes one command, `plugin:connectivity|is_metered`, and one plugin event,
/// `metered-changed` (payload `{ metered: boolean }`), which the Android side
/// fires whenever the effective metered state of the default network changes.
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("connectivity")
        .invoke_handler(tauri::generate_handler![commands::is_metered])
        .setup(|app, api| {
            #[cfg(mobile)]
            let connectivity = mobile::init(app, api)?;
            #[cfg(desktop)]
            let connectivity = desktop::init(app, api)?;
            app.manage(connectivity);
            Ok(())
        })
        .build()
}
