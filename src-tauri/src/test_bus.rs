//! A session bus of its own for a test (Linux), where there is a
//! `dbus-daemon`.

use std::{
    io::{BufRead, BufReader},
    path::PathBuf,
    process::{Child, ChildStdout, Command, Stdio},
    sync::atomic::{AtomicU32, Ordering},
};

pub struct TestBus {
    pub address: String,
    /// Where the bus finds the services it can start.
    pub services: PathBuf,
    daemon: Child,
    /// Kept to the end: the services it starts write there too.
    _said: BufReader<ChildStdout>,
}

impl TestBus {
    pub fn start() -> Option<Self> {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let name = format!(
            "dirac-bus-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        );
        let services = std::env::temp_dir().join(name);
        std::fs::create_dir_all(&services).unwrap();
        let config = services.join("bus.conf");
        std::fs::write(
            &config,
            format!(
                "<busconfig><type>session</type><listen>unix:dir={0}</listen>\
                 <servicedir>{0}</servicedir><policy context=\"default\">\
                 <allow send_destination=\"*\" eavesdrop=\"true\"/>\
                 <allow eavesdrop=\"true\"/><allow own=\"*\"/></policy></busconfig>",
                services.display()
            ),
        )
        .unwrap();
        let mut daemon = Command::new("dbus-daemon")
            .arg(format!("--config-file={}", config.display()))
            .args(["--nofork", "--print-address"])
            .stdout(Stdio::piped())
            .spawn()
            .ok()?;
        let mut said = BufReader::new(daemon.stdout.take().unwrap());
        let mut address = String::new();
        said.read_line(&mut address).unwrap();
        Some(Self {
            address: address.trim().to_owned(),
            services,
            daemon,
            _said: said,
        })
    }

    pub async fn connect(&self) -> Result<zbus::Connection, zbus::Error> {
        zbus::connection::Builder::address(self.address.as_str())
            .build()
            .await
    }
}

impl Drop for TestBus {
    fn drop(&mut self) {
        let _ = self.daemon.kill();
        let _ = self.daemon.wait();
        let _ = std::fs::remove_dir_all(&self.services);
    }
}
