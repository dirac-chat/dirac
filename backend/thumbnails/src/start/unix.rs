//! The worker shuts itself in, so it is started as any program is.

use std::process::Stdio;

use super::{Running, Worker};
use crate::Refusal;

pub(super) struct Process(tokio::process::Child);

impl Process {
    pub(super) fn kill(&mut self) {
        let _ = self.0.start_kill();
    }

    /// Waits for it to end: its exit code, and how it ended in words.
    pub(super) async fn ended(&mut self) -> std::io::Result<(Option<i32>, String)> {
        let status = self.0.wait().await?;
        Ok((status.code(), status.to_string()))
    }
}

/// Whether the worker ended so before it ran any of its own.
pub(super) fn never_began(_code: Option<i32>) -> bool {
    false
}

pub(super) async fn start(worker: &Worker) -> Result<Running, Refusal> {
    let mut command = tokio::process::Command::new(&worker.program);
    command
        .args(&worker.args)
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    // It may be this very program, which may have been told where its
    // libraries are.
    if let Some(libraries) = std::env::var_os("LD_LIBRARY_PATH") {
        command.env("LD_LIBRARY_PATH", libraries);
    }
    let mut child = command
        .spawn()
        .map_err(|e| Refusal::Unavailable(e.to_string()))?;
    Ok(Running {
        stdin: Box::new(child.stdin.take().expect("piped")),
        stdout: Box::new(child.stdout.take().expect("piped")),
        stderr: Box::new(child.stderr.take().expect("piped")),
        process: Process(child),
    })
}
