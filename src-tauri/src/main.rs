#![cfg_attr(
    all(not(debug_assertions), target_os = "windows"),
    windows_subsystem = "windows"
)]

#[cfg(target_os = "macos")]
mod menu;

#[cfg(not(debug_assertions))]
use std::collections::HashMap;
#[cfg(not(debug_assertions))]
use tauri::{Manager, WindowUrl};
#[cfg(not(debug_assertions))]
use tiny_http::{Header, Response as HttpResponse, Server};

#[cfg(not(debug_assertions))]
fn pick_local_port() -> u16 {
    if let Ok(listener) = std::net::TcpListener::bind("127.0.0.1:0") {
        if let Ok(addr) = listener.local_addr() {
            return addr.port();
        }
    }
    44548
}

#[cfg(not(debug_assertions))]
fn start_local_asset_server<R: tauri::Runtime>(app: tauri::AppHandle<R>, port: u16) {
    std::thread::spawn(move || {
        let server = match Server::http(format!("127.0.0.1:{port}")) {
            Ok(server) => server,
            Err(_) => return,
        };

        let asset_resolver = app.asset_resolver();
        for req in server.incoming_requests() {
            if let Some(mut asset) = asset_resolver.get(req.url().into()) {
                let mut headers: HashMap<String, String> = HashMap::new();
                headers.insert("Content-Type".into(), asset.mime_type);
                if let Some(csp) = asset.csp_header {
                    headers.insert("Content-Security-Policy".into(), csp);
                }

                #[cfg(target_os = "linux")]
                if let Some(response_csp) = headers.get("Content-Security-Policy") {
                    let html = String::from_utf8_lossy(&asset.bytes);
                    let body = html.replacen(tauri::utils::html::CSP_TOKEN, response_csp, 1);
                    asset.bytes = body.as_bytes().to_vec();
                }

                let mut resp = HttpResponse::from_data(asset.bytes);
                for (header, value) in headers {
                    if let Ok(h) = Header::from_bytes(header.as_bytes(), value.as_bytes()) {
                        resp.add_header(h);
                    }
                }
                let _ = req.respond(resp);
            } else {
                let _ = req.respond(HttpResponse::empty(404));
            }
        }
    });
}

fn main() {
    #[cfg(not(debug_assertions))]
    let port = pick_local_port();

    #[cfg(not(debug_assertions))]
    let mut context = tauri::generate_context!();
    #[cfg(debug_assertions)]
    let context = tauri::generate_context!();

    let builder = tauri::Builder::default();

    #[cfg(target_os = "macos")]
    let builder = builder.menu(menu::menu());

    // Only use localhost plugin in production builds.
    // In dev mode, Vite dev server handles serving.
    #[cfg(not(debug_assertions))]
    let builder = {
        let url = format!("http://127.0.0.1:{}", port).parse().unwrap();
        let window_url = WindowUrl::External(url);
        for window in &mut context.config_mut().tauri.windows {
            window.url = window_url.clone();
        }
        builder
    };

    builder
        .setup(move |_app| {
            #[cfg(not(debug_assertions))]
            {
                start_local_asset_server(_app.handle(), port);

                let app_handle = _app.handle();
                std::thread::spawn(move || {
                    let addr = format!("127.0.0.1:{port}");
                    let url = format!("http://127.0.0.1:{port}/");

                    // Retry until the localhost server is listening.
                    for _ in 0..60 {
                        if std::net::TcpStream::connect(addr.as_str()).is_ok() {
                            break;
                        }
                        std::thread::sleep(std::time::Duration::from_millis(100));
                    }

                    if let Some(window) = app_handle.get_window("main") {
                        let _ = window.eval(&format!("window.location.replace('{}');", url));
                    }
                });
            }

            Ok(())
        })
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .run(context)
        .expect("error while building tauri application")
}
