//! Android-only host operations. The document provider opens the Save dialog's
//! `content://` address. The system clipboard can write text with its preview
//! suppressed.

use std::fs::File;

use serde::{Deserialize, Serialize};
use tauri::{
    Runtime,
    plugin::{PluginApi, PluginHandle},
};

/// The Kotlin side (`android/src/main/java/DocumentsPlugin.kt`). No
/// permission names its command, so the page cannot call it.
pub(crate) struct Documents<R: Runtime>(PluginHandle<R>);

#[derive(Serialize)]
struct OpenPicked<'a> {
    uri: &'a str,
}

#[derive(Serialize)]
struct CopySensitiveText<'a> {
    text: &'a str,
}

#[derive(Deserialize)]
struct Opened {
    fd: i32,
}

impl<R: Runtime> Documents<R> {
    pub(crate) fn register<C>(api: &PluginApi<R, C>) -> Result<Self, String>
    where
        C: serde::de::DeserializeOwned,
    {
        api.register_android_plugin("chat.dirac.host", "DocumentsPlugin")
            .map(Self)
            .map_err(|e| e.to_string())
    }

    /// Writes a secret to Android's clipboard with its preview suppressed.
    pub(crate) fn copy_sensitive_text(&self, text: &str) -> std::io::Result<()> {
        self.0
            .run_mobile_plugin("copySensitiveText", CopySensitiveText { text })
            .map_err(std::io::Error::other)
    }

    /// Opens the document at `uri` for writing from its start, emptied.
    pub(crate) fn open_picked(&self, uri: &str) -> std::io::Result<File> {
        let opened: Opened = self
            .0
            .run_mobile_plugin("openPicked", OpenPicked { uri })
            .map_err(std::io::Error::other)?;
        // SAFETY: the plugin detached this descriptor from its Java owner and
        // handed it over; nothing else closes it.
        Ok(unsafe {
            use std::os::fd::FromRawFd;
            File::from_raw_fd(opened.fd)
        })
    }
}
