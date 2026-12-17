//! The runtime the backend runs on in the native apps and in the live
//! tests.
//!
//! A command or a sync is polled on a worker thread of this runtime, and
//! everything it awaits is polled in the same call, on the same stack: a
//! debug build of the SDK's encryption, verification and sync paths, with
//! the command router above them, came close enough to Tokio's default of
//! 2 MiB per thread to overflow it, which aborts the whole process. The
//! workers here get four times that.
//!
//! The browser runs the backend on its own stack (1 MiB, set by the linker)
//! and never uses this.

use std::{io, time::Duration};

/// The stack of each thread of the runtime, its blocking threads included.
/// Debug builds keep 8 MiB for unoptimized SDK frames; release builds use
/// 4 MiB, which is still twice Tokio's default.
#[cfg(debug_assertions)]
pub const THREAD_STACK: usize = 8 * 1024 * 1024;
#[cfg(not(debug_assertions))]
pub const THREAD_STACK: usize = 4 * 1024 * 1024;

/// Maximum number of blocking threads kept in the pool. Idle blocking threads
/// exit after [`BLOCKING_KEEP_ALIVE`], so a generous ceiling avoids queuing
/// under multi-account SQLite bursts or open modal dialogs at zero steady-state
/// memory cost.
#[cfg(target_os = "android")]
const MAX_BLOCKING_THREADS: usize = 16;
#[cfg(not(target_os = "android"))]
const MAX_BLOCKING_THREADS: usize = 32;

/// How long an idle blocking thread stays alive before exiting.
const BLOCKING_KEEP_ALIVE: Duration = Duration::from_secs(10);

fn worker_threads() -> usize {
    std::thread::available_parallelism().map_or(4, |n| n.get().clamp(2, 4))
}

/// A builder for the runtime, with threads of `stack` bytes. Only tests
/// pass anything but [`THREAD_STACK`].
pub fn builder(stack: usize) -> tokio::runtime::Builder {
    let mut builder = tokio::runtime::Builder::new_multi_thread();
    builder
        .enable_all()
        .worker_threads(worker_threads())
        .max_blocking_threads(MAX_BLOCKING_THREADS)
        .thread_keep_alive(BLOCKING_KEEP_ALIVE)
        .thread_name("dirac-worker")
        .thread_stack_size(stack);
    builder
}

/// The runtime a native host runs the backend on.
pub fn runtime() -> io::Result<tokio::runtime::Runtime> {
    builder(THREAD_STACK).build()
}

/// The lowest and highest address of the calling thread's stack, where the
/// system says. Only Linux and Android do here.
pub fn thread_stack() -> Option<(usize, usize)> {
    #[cfg(any(target_os = "linux", target_os = "android"))]
    {
        // SAFETY: the attributes are initialized by `pthread_getattr_np`
        // before they are read, and destroyed once.
        unsafe {
            let mut attributes: libc::pthread_attr_t = std::mem::zeroed();
            if libc::pthread_getattr_np(libc::pthread_self(), &mut attributes) != 0 {
                return None;
            }
            let mut low = std::ptr::null_mut();
            let mut size = 0;
            let read = libc::pthread_attr_getstack(&attributes, &mut low, &mut size);
            libc::pthread_attr_destroy(&mut attributes);
            (read == 0).then(|| (low as usize, low as usize + size))
        }
    }
    #[cfg(not(any(target_os = "linux", target_os = "android")))]
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The runtime's workers and blocking threads have the stack it says.
    #[test]
    fn threads_get_the_whole_stack() {
        let runtime = runtime().unwrap();
        let worker =
            runtime.block_on(async { tokio::spawn(async { thread_stack() }).await.unwrap() });
        let blocking =
            runtime.block_on(async { tokio::task::spawn_blocking(thread_stack).await.unwrap() });
        if !cfg!(any(target_os = "linux", target_os = "android")) {
            return;
        }
        for (what, stack) in [("worker", worker), ("blocking thread", blocking)] {
            let (low, high) = stack.expect("the system says where the stack is");
            assert!(
                high - low >= THREAD_STACK,
                "a {what} has {} bytes of stack",
                high - low
            );
        }
    }
}
