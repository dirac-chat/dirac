//! The stack the live tests run on ([`super::tokio`]).

use std::process::Command;

/// The tests that run alone on workers of [`BUDGET`]: those whose commands
/// go deepest into the SDK (encryption, verification, recovery and identity
/// reset, uploads through the send queue, search, unread counts over the
/// history). None of them takes a lock another test also takes: they run in
/// another process. Not `two_accounts_talk_and_survive_a_restart`, which
/// races other tests for its accounts' identities and loses on two workers.
pub const BUDGETED: &[&str] = &[
    "a_new_device_recovers_the_encrypted_history",
    "a_new_device_is_verified_by_another",
    "recent_mentions_are_found_in_the_history",
    "a_new_encrypted_room_gets_no_message_in_clear",
    "unread_counts_follow_the_rules",
    "room_keys_travel_in_an_export_and_the_identity_is_reset",
    "attachments_go_through_the_send_queue",
    "the_search_index_keeps_what_the_rooms_say",
];

/// The workers' stack in a test of [`BUDGETED`]: half of what the apps give
/// them. The command router reserves 1 MB of it in a debug build each time
/// a command runs, and counting unread messages over the history on Synapse
/// went within 22 KB of Tokio's default of 2 MiB.
pub const BUDGET: usize = 4 * 1024 * 1024;

/// The workers' stack, in a test run alone.
const WORKER_STACK: &str = "DIRAC_TEST_WORKER_STACK";
/// Set in the process a test runs alone in.
const ALONE: &str = "DIRAC_TEST_ALONE";
const METER: &str = "DIRAC_TEST_STACK_METER";

/// The stack the runtime's workers get.
pub fn worker_stack() -> usize {
    std::env::var(WORKER_STACK)
        .ok()
        .map(|bytes| {
            bytes
                .parse()
                .expect("DIRAC_TEST_WORKER_STACK is a number of bytes")
        })
        .unwrap_or(dirac_core::runtime::THREAD_STACK)
}

/// Whether this process runs one test alone, for another that waits.
pub fn in_child() -> bool {
    std::env::var_os(ALONE).is_some()
}

pub fn metered() -> bool {
    std::env::var_os(METER).is_some_and(|value| value != "0")
}

/// Whether a test ended as passed.
pub trait Passed {
    fn passed() -> Self;
}

impl Passed for () {
    fn passed() -> Self {}
}

impl<E> Passed for Result<(), E> {
    fn passed() -> Self {
        Ok(())
    }
}

/// A test's future before it was first polled.
pub struct Unpolled<F>(pub F);

// SAFETY: `#[tokio::test]` hands the test's body over before it was first
// polled, and a test function takes no arguments: the future holds nothing
// yet. Whatever in it is not `Send` is made while it runs, on the one thread
// that polls it, and the thread that handed it over waits for that one to
// end.
unsafe impl<F> Send for Unpolled<F> {}

impl<F> Unpolled<F> {
    pub fn into_inner(self) -> F {
        self.0
    }
}

/// Runs the test `name` in a process of its own, on workers of [`BUDGET`],
/// and fails if it fails there. What it wrote is written here.
pub fn run_alone(name: &str) {
    let mut command = Command::new(std::env::current_exe().expect("the test binary's path"));
    command
        .args([name, "--exact", "--include-ignored", "--nocapture"])
        .env(ALONE, "1")
        .env(WORKER_STACK, BUDGET.to_string())
        .stdin(std::process::Stdio::null());
    #[cfg(any(target_os = "linux", target_os = "android"))]
    {
        use std::os::unix::process::CommandExt;
        // SAFETY: only an async-signal-safe call between fork and exec.
        // The test goes when the suite does, as it would in its thread.
        unsafe {
            command.pre_exec(|| {
                libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL);
                Ok(())
            });
        }
    }
    let run = command.output().expect("the test's process starts");
    let out = String::from_utf8_lossy(&run.stdout);
    let err = String::from_utf8_lossy(&run.stderr);
    print!("{out}");
    eprint!("{err}");
    let overflowed = err.contains("has overflowed its stack");
    #[cfg(unix)]
    let signal = std::os::unix::process::ExitStatusExt::signal(&run.status);
    #[cfg(not(unix))]
    let signal: Option<i32> = None;
    assert!(
        !overflowed,
        "{name} overflowed a stack of {BUDGET} bytes on a worker, in a process of its own (its \
         output is above)"
    );
    assert!(
        signal.is_none(),
        "{name} was ended by signal {signal:?}, in a process of its own (its output is above)"
    );
    assert!(
        run.status.success(),
        "{name} failed, in a process of its own (its output is above)"
    );
    assert!(
        out.contains("test result: ok. 1 passed"),
        "no test named {name} ran (its output is above)"
    );
}

/// Written over the unused part of a thread's stack, to tell later how far
/// down it was used.
const PAINT: usize = 0x5a17_e5a1_7e5a_17e5_u64 as usize;
/// Left alone at the stack's low end.
const SKIP: usize = 4096;

/// Paints the calling thread's stack below the caller.
#[inline(never)]
pub fn paint() {
    let Some((low, _)) = dirac_core::runtime::thread_stack() else {
        return;
    };
    let here = 0u8;
    let below = std::ptr::addr_of!(here) as usize - 64 * 1024;
    let mut at = (low + SKIP).next_multiple_of(8);
    while at < below {
        // SAFETY: the thread's own stack, below everything it uses now.
        unsafe { std::ptr::write_volatile(at as *mut usize, PAINT) };
        at += 8;
    }
}

/// How much of the calling thread's stack was used at most since it was
/// painted, and how large it is.
pub fn peak() -> Option<(usize, usize)> {
    let (low, high) = dirac_core::runtime::thread_stack()?;
    let mut at = (low + SKIP).next_multiple_of(8);
    // SAFETY: the thread's own stack, below everything it uses now.
    while at < high && unsafe { std::ptr::read_volatile(at as *const usize) } == PAINT {
        at += 8;
    }
    Some((high - at, high - low))
}
