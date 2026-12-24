//! `dirac-server`: the Dirac backend on a server of your own. Settings come
//! from the environment (see `Config::from_env`); `RUST_LOG` sets what is
//! logged.

use dirac_host_server::{Config, Server, serve};

fn main() -> std::process::ExitCode {
    // `dirac-server thumbnail-worker`: the server's own worker for
    // thumbnails of pictures, which it starts for each one
    // (`dirac_core::prefetch::thumbnail`). It reads its standard input;
    // `thumbnail-worker --probe <test> <value>` tests its confinement instead.
    if let Some(ended) = dirac_core::prefetch::thumbnail::run_as_worker(std::env::args_os()) {
        return std::process::ExitCode::from(ended as u8);
    }
    // `dirac-server health`: whether the server here answers, for a
    // container's health check (the image has no HTTP client of its own).
    if std::env::args().nth(1).as_deref() == Some("health") {
        return health();
    }
    // `dirac-server new-store-key <file>`: writes a new store key, for
    // `DIRAC_SERVER_STORE_KEY_FILE`.
    if std::env::args().nth(1).as_deref() == Some("new-store-key") {
        let Some(path) = std::env::args_os().nth(2) else {
            eprintln!("dirac-server new-store-key: name the file to write the key to");
            return std::process::ExitCode::from(2);
        };
        let path = std::path::PathBuf::from(path);
        return match dirac_host_server::store_key::make(&path) {
            Ok(()) => {
                println!(
                    "wrote a new store key to {}: keep a copy of it apart from the data, since without it the data cannot be read",
                    path.display()
                );
                std::process::ExitCode::SUCCESS
            }
            Err(error) => {
                eprintln!("dirac-server: {error}");
                std::process::ExitCode::FAILURE
            }
        };
    }
    #[cfg(target_os = "linux")]
    allow_open_files();
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| {
                "info,matrix_sdk=warn,matrix_sdk_ui=warn,matrix_sdk_crypto=warn".into()
            }),
        )
        .with_writer(|| dirac_core::log_redact::Redacting(std::io::stderr()))
        .init();
    let config = match Config::from_env() {
        Ok(config) => config,
        Err(error) => {
            eprintln!("dirac-server: {error}");
            return std::process::ExitCode::from(2);
        }
    };
    let runtime = match dirac_core::runtime::server_runtime() {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("dirac-server: could not start the runtime: {error}");
            return std::process::ExitCode::FAILURE;
        }
    };
    match runtime.block_on(run(config)) {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(error) => {
            tracing::error!("{error}");
            std::process::ExitCode::FAILURE
        }
    }
}

/// Lets the server hold as many files and connections open as the system
/// allows it to, within reason: it starts out with 1024 in many containers,
/// which its stores, its syncs and its browsers share.
#[cfg(target_os = "linux")]
fn allow_open_files() {
    const WANTED: libc::rlim_t = 65_536;
    let mut limit = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    // SAFETY: both calls are given a limit of this function's own.
    unsafe {
        if libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) == 0 && limit.rlim_cur < WANTED {
            limit.rlim_cur = WANTED.min(limit.rlim_max);
            libc::setrlimit(libc::RLIMIT_NOFILE, &limit);
        }
    }
}

async fn run(config: Config) -> Result<(), String> {
    let listen = config.listen;
    if !listen.ip().is_loopback() && !config.allow_http && config.trusted_proxies.is_empty() {
        tracing::warn!(
            %listen,
            "no trusted proxy is set and plain HTTP is not allowed: only this machine can reach the server"
        );
    }
    // Before the accounts start: they would only be cut off again. Whoever
    // connects meanwhile waits for the start.
    let listener = tokio::net::TcpListener::bind(listen)
        .await
        .map_err(|e| format!("could not listen on {listen}: {e}"))?;
    let server = Server::start(config).await?;
    tracing::info!(%listen, "the Dirac server is listening");
    serve(server, listener, stopped())
        .await
        .map_err(|e| format!("the server stopped: {e}"))
}

/// Resolves when the process is asked to stop.
async fn stopped() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut term = signal(SignalKind::terminate()).expect("signals can be heard");
        tokio::select! {
            _ = term.recv() => {}
            _ = tokio::signal::ctrl_c() => {}
        }
    }
    #[cfg(not(unix))]
    let _ = tokio::signal::ctrl_c().await;
    tracing::info!("stopping");
}

/// Asks the server this environment describes whether it is up.
fn health() -> std::process::ExitCode {
    use std::io::{Read, Write};
    let healthy = (|| {
        let mut addr = Config::from_env().ok()?.listen;
        if addr.ip().is_unspecified() {
            addr.set_ip(std::net::Ipv4Addr::LOCALHOST.into());
        }
        let timeout = std::time::Duration::from_secs(4);
        let mut stream = std::net::TcpStream::connect_timeout(&addr, timeout).ok()?;
        stream.set_read_timeout(Some(timeout)).ok()?;
        stream
            .write_all(
                b"GET /_dirac/health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
            )
            .ok()?;
        let mut answer = String::new();
        stream.read_to_string(&mut answer).ok()?;
        answer.starts_with("HTTP/1.1 200").then_some(())
    })();
    match healthy {
        Some(()) => std::process::ExitCode::SUCCESS,
        None => std::process::ExitCode::FAILURE,
    }
}
