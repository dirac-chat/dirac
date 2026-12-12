// Copyright 2019-2023 Tauri Programme within The Commons Conservancy
// SPDX-License-Identifier: Apache-2.0
// SPDX-License-Identifier: MIT
// Changed for Dirac, see VENDOR.md.

use std::sync::Arc;

use tauri::{
    AppHandle, Resource, Runtime,
    plugin::{self, TauriPlugin},
};
use zbus::{
    blocking::{Connection, connection::Builder},
    interface,
    names::WellKnownName,
};

use crate::{
    ANSWER_PATIENCE, Look, SingleInstanceCallback, manage_instance_lock, settle, this_start,
};

/// Owns the D-Bus name, released when the app exits (see [`crate::destroy`]).
struct InstanceLock {
    connection: Connection,
    name: String,
}

impl Resource for InstanceLock {}

impl Drop for InstanceLock {
    fn drop(&mut self) {
        if let Ok(name) = WellKnownName::try_from(self.name.as_str()) {
            let _ = self.connection.release_name(name);
        }
    }
}

struct SingleInstanceDBus<R: Runtime> {
    callback: Arc<SingleInstanceCallback<R>>,
    app_handle: AppHandle<R>,
}

#[interface(name = "org.SingleInstance.DBus")]
impl<R: Runtime> SingleInstanceDBus<R> {
    /// On a thread of its own: the callback may wait for the main thread,
    /// which, as the app ends, waits for this connection to give up the name.
    async fn execute_callback(&self, argv: Vec<String>, cwd: String) -> bool {
        let (answer, answered) = tokio::sync::oneshot::channel();
        let (callback, app) = (self.callback.clone(), self.app_handle.clone());
        std::thread::spawn(move || {
            let _ = answer.send(callback(&app, argv, cwd));
        });
        answered.await.unwrap_or(false)
    }
}

pub fn init<R: Runtime>(callback: Arc<SingleInstanceCallback<R>>) -> TauriPlugin<R> {
    plugin::Builder::new("single-instance")
        .setup(move |app, _api| {
            let name = format!("{}.SingleInstance", app.config().identifier);
            let path = format!("/{}", name.replace('.', "/").replace('-', "_"));
            settle(app, || match claim(app, &callback, &name, &path) {
                Ok(connection) => {
                    let name = name.clone();
                    manage_instance_lock(app, InstanceLock { connection, name });
                    Look::Alone
                }
                Err(zbus::Error::NameTaken) => hand_over(&name, &path),
                // Without a session bus there is no way to find other copies.
                Err(error) => {
                    tracing::warn!(
                        "single-instance: D-Bus session bus unavailable, launching normally: {error}"
                    );
                    Look::Alone
                }
            });
            Ok(())
        })
        .build()
}

/// Takes the name, with the object that answers second starts behind it.
fn claim<R: Runtime>(
    app: &AppHandle<R>,
    callback: &Arc<SingleInstanceCallback<R>>,
    name: &str,
    path: &str,
) -> zbus::Result<Connection> {
    let object = SingleInstanceDBus {
        callback: callback.clone(),
        app_handle: app.clone(),
    };
    Builder::session()?
        .name(name)?
        .replace_existing_names(false)
        .allow_name_replacements(false)
        .serve_at(path, object)?
        .build()
}

/// Hands this start to the copy that has the name. One that is ending may
/// refuse, go without an answer, or be gone while the bus still has its
/// name.
fn hand_over(name: &str, path: &str) -> Look {
    let (cwd, args) = this_start();
    let reply = Builder::session()
        .and_then(|builder| builder.method_timeout(ANSWER_PATIENCE).build())
        .and_then(|connection| {
            connection.call_method(
                Some(name),
                path,
                Some("org.SingleInstance.DBus"),
                "ExecuteCallback",
                &(args, cwd.as_str()),
            )
        });
    match reply {
        // The version before this one answers without a body, and took it.
        Ok(reply) if reply.body().deserialize::<bool>().unwrap_or(true) => Look::Taken,
        Ok(_) => Look::Again("it is ending".to_owned()),
        Err(error) => Look::Again(error.to_string()),
    }
}
