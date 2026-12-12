//! What the computer says against fetching media ahead: a metered
//! connection, or running on its battery. Read every few seconds while the
//! pre-fetch is switched on (`follow`), from what each system offers:
//!
//! - Linux: NetworkManager's `Metered` (yes, or guessed so) and UPower's
//!   `OnBattery`, over the system bus. Without those services the
//!   connection counts as not metered and the power as plugged in.
//! - Windows: the cost of the connection used for the internet, as the
//!   user or the carrier set it, and the power line's status.
//! - macOS: the network path's "expensive" (a cellular link or a phone's
//!   hotspot) and "constrained" (Low Data Mode), and the power source in
//!   use.
//!
//! What cannot be read never holds anything back.

use std::{sync::Arc, time::Duration};

use dirac_core::prefetch::service::{Hold, Service};

/// How often they are read while the pre-fetch is switched on.
const EVERY: Duration = Duration::from_secs(10);

/// What was read.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct Conditions {
    metered: bool,
    on_battery: bool,
}

impl Conditions {
    fn hold(self) -> Option<Hold> {
        if self.metered {
            Some(Hold::Metered)
        } else {
            self.on_battery.then_some(Hold::Battery)
        }
    }
}

/// Holds the pre-fetch back while the computer says so, for as long as the
/// process runs. The first answer is there when this returns, before the
/// backend starts. Not for an async thread itself, but on one's runtime.
pub fn follow(service: &Arc<Service>) {
    let mut settings = service.subscribe();
    if settings.borrow_and_update().enabled {
        service.set_hold(read().hold());
    }
    let service = service.clone();
    tokio::spawn(async move {
        loop {
            if settings.borrow_and_update().enabled {
                let now = tokio::task::spawn_blocking(read).await.unwrap_or_default();
                service.set_hold(now.hold());
                let _ = tokio::time::timeout(EVERY, settings.changed()).await;
            } else if settings.changed().await.is_err() {
                break;
            }
        }
    });
}

/// Reads them now. May wait on the system for a moment: not for an async
/// thread itself, but on one's runtime.
fn read() -> Conditions {
    Conditions {
        metered: system::metered().unwrap_or(false),
        on_battery: system::on_battery().unwrap_or(false),
    }
}

#[cfg(target_os = "linux")]
mod system {
    use std::time::Duration;

    use zbus::{
        Connection, OwnedVariant, Proxy, Variant, connection,
        fdo::DBusProxy,
        proxy::{self, CacheProperties, MethodFlags},
    };

    /// `NMMetered`: yes, and guessed yes.
    const METERED: [u32; 2] = [1, 3];

    /// The system bus, joined once and again after it was lost.
    async fn bus() -> Option<Connection> {
        static BUS: tokio::sync::Mutex<Option<Connection>> = tokio::sync::Mutex::const_new(None);
        let mut bus = BUS.lock().await;
        if match bus.as_ref() {
            Some(bus) => lost(bus).await,
            None => true,
        } {
            *bus = connection::Builder::system()
                .method_timeout(Duration::from_secs(2))
                .build()
                .await
                .ok();
        }
        bus.clone()
    }

    async fn lost(bus: &Connection) -> bool {
        match DBusProxy::new(bus).await {
            Ok(daemon) => daemon.get_id().await.is_err(),
            Err(_) => true,
        }
    }

    /// A property of a service that is running: one that is not is not
    /// started for it.
    fn property(service: &str, path: &str, name: &str) -> Option<OwnedVariant> {
        tokio::runtime::Handle::current().block_on(async {
            let bus = bus().await?;
            let object: Proxy<'_> = proxy::Builder::new(&bus)
                .destination(service)
                .path(path)
                .interface("org.freedesktop.DBus.Properties")
                .cache_properties(CacheProperties::No)
                .build()
                .await
                .ok()?;
            object
                .call_with_flags("Get", MethodFlags::NO_AUTO_START, &(service, name))
                .await
                .ok()
                .flatten()
        })
    }

    pub fn metered() -> Option<bool> {
        let value = property(
            "org.freedesktop.NetworkManager",
            "/org/freedesktop/NetworkManager",
            "Metered",
        )?;
        match &*value {
            Variant::U32(metered) => Some(METERED.contains(metered)),
            _ => None,
        }
    }

    pub fn on_battery() -> Option<bool> {
        let value = property(
            "org.freedesktop.UPower",
            "/org/freedesktop/UPower",
            "OnBattery",
        )?;
        match &*value {
            Variant::Bool(on_battery) => Some(*on_battery),
            _ => None,
        }
    }
}

#[cfg(windows)]
mod system {
    use windows::{
        Networking::Connectivity::{NetworkCostType, NetworkInformation},
        Win32::System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS},
    };

    /// None also without a connection to the internet.
    pub fn metered() -> Option<bool> {
        let cost = NetworkInformation::GetInternetConnectionProfile()
            .ok()?
            .GetConnectionCost()
            .ok()?;
        let kind = cost.NetworkCostType().ok()?;
        Some(
            kind == NetworkCostType::Fixed
                || kind == NetworkCostType::Variable
                || cost.Roaming().unwrap_or(false)
                || cost.OverDataLimit().unwrap_or(false)
                || cost.ApproachingDataLimit().unwrap_or(false),
        )
    }

    pub fn on_battery() -> Option<bool> {
        let mut status = SYSTEM_POWER_STATUS::default();
        // SAFETY: fills the structure it is given.
        unsafe { GetSystemPowerStatus(&mut status) }.ok()?;
        // 1 is plugged in, 255 unknown.
        Some(status.ACLineStatus == 0)
    }
}

#[cfg(target_os = "macos")]
mod system {
    use std::{
        ffi::c_void,
        sync::{
            OnceLock,
            atomic::{AtomicBool, Ordering},
            mpsc,
        },
        time::Duration,
    };

    use block2::{Block, RcBlock};
    use core_foundation::{
        base::{CFType, CFTypeRef, TCFType},
        string::{CFString, CFStringRef},
    };
    use dispatch2::{DispatchQueue, DispatchRetained};

    #[link(name = "Network", kind = "framework")]
    unsafe extern "C" {
        fn nw_path_monitor_create() -> *mut c_void;
        fn nw_path_monitor_set_queue(monitor: *mut c_void, queue: &DispatchQueue);
        fn nw_path_monitor_set_update_handler(
            monitor: *mut c_void,
            handler: &Block<dyn Fn(*mut c_void)>,
        );
        fn nw_path_monitor_start(monitor: *mut c_void);
        fn nw_path_is_expensive(path: *mut c_void) -> bool;
        fn nw_path_is_constrained(path: *mut c_void) -> bool;
    }

    #[link(name = "IOKit", kind = "framework")]
    unsafe extern "C" {
        fn IOPSCopyPowerSourcesInfo() -> CFTypeRef;
        fn IOPSGetProvidingPowerSourceType(snapshot: CFTypeRef) -> CFStringRef;
    }

    static METERED: AtomicBool = AtomicBool::new(false);

    /// The system tells of the path in use when the monitor starts and at
    /// each change; the monitor runs for as long as the app does.
    pub fn metered() -> Option<bool> {
        static QUEUE: OnceLock<Option<DispatchRetained<DispatchQueue>>> = OnceLock::new();
        QUEUE
            .get_or_init(|| {
                let queue = DispatchQueue::new("chat.dirac.network-path", None);
                let (told, first) = mpsc::channel();
                let handler = RcBlock::new(move |path: *mut c_void| {
                    // SAFETY: the path the system hands over lives for the call.
                    let metered =
                        unsafe { nw_path_is_expensive(path) || nw_path_is_constrained(path) };
                    METERED.store(metered, Ordering::Relaxed);
                    let _ = told.send(());
                });
                // SAFETY: the monitor is kept for good (never released), copies
                // the handler and retains the queue; both are set before it
                // starts, as it wants.
                unsafe {
                    let monitor = nw_path_monitor_create();
                    if monitor.is_null() {
                        return None;
                    }
                    nw_path_monitor_set_queue(monitor, &queue);
                    nw_path_monitor_set_update_handler(monitor, &handler);
                    nw_path_monitor_start(monitor);
                }
                let _ = first.recv_timeout(Duration::from_secs(1));
                Some(queue)
            })
            .as_ref()?;
        Some(METERED.load(Ordering::Relaxed))
    }

    pub fn on_battery() -> Option<bool> {
        // SAFETY: the snapshot is ours to release, which its wrapper does;
        // the name belongs to the snapshot and is read while that lives.
        unsafe {
            let info = IOPSCopyPowerSourcesInfo();
            if info.is_null() {
                return None;
            }
            let info = CFType::wrap_under_create_rule(info);
            let source = IOPSGetProvidingPowerSourceType(info.as_CFTypeRef());
            if source.is_null() {
                return None;
            }
            Some(CFString::wrap_under_get_rule(source) == "Battery Power")
        }
    }
}

#[cfg(not(any(target_os = "linux", windows, target_os = "macos")))]
mod system {
    pub fn metered() -> Option<bool> {
        None
    }
    pub fn on_battery() -> Option<bool> {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_metered_connection_is_said_before_the_battery() {
        let hold = |metered, on_battery| {
            Conditions {
                metered,
                on_battery,
            }
            .hold()
        };
        assert_eq!(hold(false, false), None);
        assert_eq!(hold(true, true), Some(Hold::Metered));
        assert_eq!(hold(false, true), Some(Hold::Battery));
    }

    /// Reading them answers on every system, whatever runs there.
    #[tokio::test]
    async fn they_are_read() {
        tokio::task::spawn_blocking(read).await.unwrap();
    }
}
