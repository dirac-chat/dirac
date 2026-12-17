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

/// Maximum number of blocking threads kept in the pool of an app. Idle blocking threads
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

/// A builder for an app's runtime, with threads of `stack` bytes: one
/// person's accounts, so a few workers do. Only tests pass anything but
/// [`THREAD_STACK`].
pub fn builder(stack: usize) -> tokio::runtime::Builder {
    let mut builder = server_builder(stack);
    builder
        .worker_threads(worker_threads())
        .max_blocking_threads(MAX_BLOCKING_THREADS)
        .thread_keep_alive(BLOCKING_KEEP_ALIVE);
    builder
}

/// A builder for the self-hosted server's runtime: it serves several
/// people, so it keeps Tokio's defaults (a worker for each core, up to 512
/// blocking threads), only with the stack the backend needs.
pub fn server_builder(stack: usize) -> tokio::runtime::Builder {
    let mut builder = tokio::runtime::Builder::new_multi_thread();
    builder
        .enable_all()
        .thread_name("dirac-worker")
        .thread_stack_size(stack);
    #[cfg(target_pointer_width = "32")]
    builder.max_blocking_threads(MAX_BLOCKING_THREADS_32_BIT);
    builder
}

/// At most this many blocking threads at once where addresses are 32 bits
/// wide: together they reserve no more address space than Tokio's default
/// of 512 threads of 2 MiB.
#[cfg(target_pointer_width = "32")]
const MAX_BLOCKING_THREADS_32_BIT: usize = 128;

/// The runtime a native app runs the backend on.
pub fn runtime() -> io::Result<tokio::runtime::Runtime> {
    builder(THREAD_STACK).build()
}

/// The runtime the self-hosted server runs the backend on.
pub fn server_runtime() -> io::Result<tokio::runtime::Runtime> {
    server_builder(THREAD_STACK).build()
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

    /// The self-hosted server serves several people: a worker for each core
    /// and more blocking work at once than one person's app needs.
    #[test]
    fn the_server_runtime_is_not_held_to_an_apps_limits() {
        use std::sync::{Arc, Condvar, Mutex};
        let runtime = server_runtime().unwrap();
        let cores = std::thread::available_parallelism().map_or(1, |n| n.get());
        assert_eq!(runtime.metrics().num_workers(), cores);
        // Twice an app's ceiling of blocking threads, all running at once.
        let together = 2 * MAX_BLOCKING_THREADS + 1;
        let met = Arc::new((Mutex::new(0usize), Condvar::new()));
        let all_met = runtime.block_on(async {
            let tasks: Vec<_> = (0..together)
                .map(|_| {
                    let met = met.clone();
                    tokio::task::spawn_blocking(move || {
                        let (count, arrived) = &*met;
                        let mut count = count.lock().unwrap();
                        *count += 1;
                        arrived.notify_all();
                        let (count, timeout) = arrived
                            .wait_timeout_while(count, std::time::Duration::from_secs(10), |n| {
                                *n < together
                            })
                            .unwrap();
                        drop(count);
                        !timeout.timed_out()
                    })
                })
                .collect();
            let mut all = true;
            for task in tasks {
                all &= task.await.unwrap();
            }
            all
        });
        assert!(all_met, "blocking work waited for a free thread");
    }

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
