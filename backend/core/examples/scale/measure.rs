//! What this process has used so far, and what a stretch of it took.

use std::{
    alloc::{GlobalAlloc, Layout, System},
    path::Path,
    sync::atomic::{AtomicU64, Ordering::Relaxed},
    time::{Duration, Instant},
};

use serde_json::{Value, json};

static LIVE: AtomicU64 = AtomicU64::new(0);
static MADE: AtomicU64 = AtomicU64::new(0);
static ASKED: AtomicU64 = AtomicU64::new(0);

/// The system's allocator, counting.
pub struct Allocations;

// SAFETY: hands every call on to the system's allocator as it is.
unsafe impl GlobalAlloc for Allocations {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        LIVE.fetch_add(layout.size() as u64, Relaxed);
        MADE.fetch_add(1, Relaxed);
        ASKED.fetch_add(layout.size() as u64, Relaxed);
        unsafe { System.alloc(layout) }
    }

    unsafe fn dealloc(&self, at: *mut u8, layout: Layout) {
        LIVE.fetch_sub(layout.size() as u64, Relaxed);
        unsafe { System.dealloc(at, layout) }
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        LIVE.fetch_add(layout.size() as u64, Relaxed);
        MADE.fetch_add(1, Relaxed);
        ASKED.fetch_add(layout.size() as u64, Relaxed);
        unsafe { System.alloc_zeroed(layout) }
    }

    unsafe fn realloc(&self, at: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        LIVE.fetch_add(size as u64, Relaxed);
        LIVE.fetch_sub(layout.size() as u64, Relaxed);
        MADE.fetch_add(1, Relaxed);
        ASKED.fetch_add(size.saturating_sub(layout.size()) as u64, Relaxed);
        unsafe { System.realloc(at, layout, size) }
    }
}

#[cfg(unix)]
fn usage() -> libc::rusage {
    // SAFETY: `getrusage` fills the struct, which is plain numbers.
    unsafe {
        let mut usage = std::mem::zeroed();
        libc::getrusage(libc::RUSAGE_SELF, &mut usage);
        usage
    }
}

/// The processor time of this process, all its threads together.
#[cfg(unix)]
pub fn cpu() -> Duration {
    let usage = usage();
    let time = |t: libc::timeval| {
        Duration::from_secs(t.tv_sec as u64) + Duration::from_micros(t.tv_usec as u64)
    };
    time(usage.ru_utime) + time(usage.ru_stime)
}

#[cfg(not(unix))]
pub fn cpu() -> Duration {
    Duration::ZERO
}

/// How often a thread of this process went to sleep of its own accord, and
/// so was woken again.
fn wakeups() -> u64 {
    #[cfg(unix)]
    return usage().ru_nvcsw as u64;
    #[cfg(not(unix))]
    0
}

/// A number the kernel gives in `file` after `name`, on Linux.
fn told(file: &str, name: &str) -> u64 {
    std::fs::read_to_string(file)
        .unwrap_or_default()
        .lines()
        .find_map(|line| {
            line.strip_prefix(name)?
                .split_whitespace()
                .next()?
                .parse()
                .ok()
        })
        .unwrap_or(0)
}

pub fn disk_mib(dir: &Path) -> u64 {
    fn bytes(dir: &Path) -> u64 {
        std::fs::read_dir(dir)
            .into_iter()
            .flatten()
            .flatten()
            .map(|entry| match entry.metadata() {
                Ok(metadata) if metadata.is_dir() => bytes(&entry.path()),
                Ok(metadata) => metadata.len(),
                Err(_) => 0,
            })
            .sum()
    }
    bytes(dir) >> 20
}

/// A stretch being measured.
pub struct Span {
    what: &'static str,
    started: Instant,
    there: Option<Duration>,
    laps: serde_json::Map<String, Value>,
    cpu: Duration,
    wakeups: u64,
    made: u64,
    asked: u64,
    wrote: u64,
    syscalls: u64,
}

impl Span {
    pub fn new(what: &'static str) -> Self {
        Self {
            what,
            started: Instant::now(),
            there: None,
            laps: Default::default(),
            cpu: cpu(),
            wakeups: wakeups(),
            made: MADE.load(Relaxed),
            asked: ASKED.load(Relaxed),
            wrote: told("/proc/self/io", "wchar:"),
            syscalls: told("/proc/self/io", "syscw:"),
        }
    }

    /// What was waited for is there.
    pub fn there(&mut self) {
        self.there = Some(self.started.elapsed());
    }

    /// Something on the way is there.
    pub fn lap(&mut self, name: &str) {
        self.laps
            .insert(name.to_owned(), millis(self.started.elapsed()));
    }

    pub fn done(self, more: Value) {
        let mut line = json!({
            "what": self.what,
            "ms": self.there.map(millis),
            "cpu_ms": millis(cpu() - self.cpu),
            "wakeups": wakeups() - self.wakeups,
            "allocations": MADE.load(Relaxed) - self.made,
            "allocated_mib": (ASKED.load(Relaxed) - self.asked) >> 20,
            "wrote_kib": (told("/proc/self/io", "wchar:") - self.wrote) >> 10,
            "writes": told("/proc/self/io", "syscw:") - self.syscalls,
            "rss_mib": told("/proc/self/status", "VmRSS:") >> 10,
            "live_mib": LIVE.load(Relaxed) >> 20,
        });
        let line_fields = line.as_object_mut().expect("an object");
        line_fields.extend(self.laps);
        line_fields.extend(more.as_object().cloned().unwrap_or_default());
        println!("{line}");
    }
}

fn millis(time: Duration) -> Value {
    json!((time.as_secs_f64() * 10_000.0).round() / 10.0)
}
