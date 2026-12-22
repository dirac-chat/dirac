//! `tokio` as the live tests name it: the crate itself, except for the
//! runtime `#[tokio::test(flavor = "multi_thread")]` builds, which is the
//! backend's own ([`dirac_core::runtime`]): workers with the stack the apps
//! give them. A test file takes it with `use support::tokio;`, and its tests
//! need no other change.
//!
//! - The test's own future runs on a thread of the same stack, instead of
//!   the test harness's thread.
//! - The tests in `stack::BUDGETED` run in a process of their own, on two workers
//!   with less of that stack (`stack::BUDGET`). What they do must fit there: one
//!   that overflows it fails, and names itself, instead of aborting the
//!   whole suite. The apps keep the margin.
//! - The tests in `stack::TIMED` run in a process of their own too, on the
//!   apps' stack.
//! - `DIRAC_TEST_WORKER_STACK=<bytes>` gives every other test's workers that
//!   stack instead.
//! - `DIRAC_TEST_STACK_METER=1` writes how much stack each test's workers
//!   and its own thread used at most (Linux only), as
//!   `stack: <test>: workers used <bytes> of <bytes>, the test's thread <bytes> of <bytes>`.

#[allow(unused_imports)]
pub use ::tokio::*;

pub mod runtime {
    #[allow(unused_imports)]
    pub use ::tokio::runtime::*;

    use std::{
        future::Future,
        sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        },
    };

    use super::super::stack;

    /// The builder `#[tokio::test]` calls.
    pub struct Builder {
        multi_thread: bool,
        workers: Option<usize>,
        paused: bool,
    }

    impl Builder {
        pub fn new_multi_thread() -> Self {
            Self {
                multi_thread: true,
                workers: None,
                paused: false,
            }
        }

        pub fn new_current_thread() -> Self {
            Self {
                multi_thread: false,
                workers: None,
                paused: false,
            }
        }

        pub fn worker_threads(&mut self, workers: usize) -> &mut Self {
            self.workers = Some(workers);
            self
        }

        pub fn start_paused(&mut self, paused: bool) -> &mut Self {
            self.paused = paused;
            self
        }

        /// Always on.
        pub fn enable_all(&mut self) -> &mut Self {
            self
        }

        pub fn build(&mut self) -> std::io::Result<Runtime> {
            let worker_stack = stack::worker_stack();
            let mut builder = if self.multi_thread {
                let mut builder = dirac_core::runtime::builder(worker_stack);
                // Many live tests run at once. Giving each runtime as many
                // workers as the machine has cores multiplies the suite's
                // concurrency without giving one test more useful work.
                let workers = if stack::budgeted() {
                    2
                } else {
                    self.workers.unwrap_or(4)
                };
                builder.worker_threads(workers);
                builder
            } else {
                let mut builder = ::tokio::runtime::Builder::new_current_thread();
                builder.enable_all();
                builder
            };
            builder.start_paused(self.paused);
            let peak = Arc::new(AtomicUsize::new(0));
            if stack::metered() {
                let seen = peak.clone();
                builder
                    .on_thread_start(stack::paint)
                    .on_thread_stop(move || {
                        if let Some((used, _)) = stack::peak() {
                            seen.fetch_max(used, Ordering::Relaxed);
                        }
                    });
            }
            Ok(Runtime {
                runtime: builder.build()?,
                worker_stack: self.multi_thread.then_some(worker_stack),
                peak,
            })
        }
    }

    /// The runtime `#[tokio::test]` blocks on.
    pub struct Runtime {
        runtime: ::tokio::runtime::Runtime,
        /// The workers' stack; none for a runtime on the test's own thread.
        worker_stack: Option<usize>,
        /// The most stack a worker used, when metered.
        peak: Arc<AtomicUsize>,
    }

    impl Runtime {
        pub fn block_on<F>(self, test: F) -> F::Output
        where
            F: Future,
            F::Output: Send + stack::Passed,
        {
            let Some(worker_stack) = self.worker_stack else {
                return self.runtime.block_on(test);
            };
            let name = std::thread::current().name().map(str::to_owned);
            if let Some(name) = &name
                && let Some(stack) = stack::alone(name)
            {
                drop(test);
                stack::run_alone(name, stack);
                return <F::Output as stack::Passed>::passed();
            }
            let test = stack::Unpolled(test);
            let runtime = &self.runtime;
            let (output, own) = std::thread::scope(|scope| {
                let mut thread =
                    std::thread::Builder::new().stack_size(dirac_core::runtime::THREAD_STACK);
                if let Some(name) = &name {
                    thread = thread.name(name.clone());
                }
                let driver = thread
                    .spawn_scoped(scope, move || {
                        let metered = stack::metered();
                        if metered {
                            stack::paint();
                        }
                        let output = runtime.block_on(test.into_inner());
                        (output, if metered { stack::peak() } else { None })
                    })
                    .expect("the test's thread starts");
                match driver.join() {
                    Ok(done) => done,
                    Err(panic) => std::panic::resume_unwind(panic),
                }
            });
            if let Some((own, own_size)) = own {
                let Self { runtime, peak, .. } = self;
                // Joins the workers, which measure as they stop.
                drop(runtime);
                eprintln!(
                    "stack: {}: workers used {} of {worker_stack}, the test's thread {own} of {own_size}",
                    name.as_deref().unwrap_or("?"),
                    peak.load(Ordering::Relaxed),
                );
            }
            output
        }
    }
}
