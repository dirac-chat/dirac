#![cfg_attr(
    all(not(debug_assertions), target_os = "windows"),
    windows_subsystem = "windows"
)]

#[cfg(desktop)]
mod after_restart;
#[cfg(desktop)]
mod appearance;
#[cfg(all(feature = "capture-probe", target_os = "macos"))]
mod capture_probe;
#[cfg(desktop)]
mod desktop;
#[cfg(target_os = "linux")]
mod linux_notifications;
#[cfg(target_os = "macos")]
mod mac_notifications;
#[cfg(any(target_os = "macos", all(test, unix)))]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
mod mac_restart;
mod media_permission;
#[cfg(target_os = "macos")]
mod menu;
#[cfg(desktop)]
mod message_box;
#[cfg(target_os = "linux")]
mod pasted_files;
#[cfg(desktop)]
mod question_window;
#[cfg(desktop)]
mod questions;
#[cfg(desktop)]
mod shell_notifications;
#[cfg(desktop)]
mod store;
#[cfg(windows)]
mod store_package;
#[cfg(desktop)]
mod update;
#[cfg(desktop)]
mod update_checks;
#[cfg(windows)]
mod update_window;
#[cfg(desktop)]
mod updates;
#[cfg(windows)]
mod webview2_capture;
#[cfg(windows)]
mod windows_notifications;
#[cfg(target_os = "macos")]
mod wkwebview_capture;

fn main() {
    // Started by the app itself to make a thumbnail: it ends here.
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    dirac_host_tauri::run_as_thumbnail_worker();

    // Before spawning any runtime or Tauri threads: bound glibc arena growth on
    // Linux, then install the backend's runtime.
    dirac_host_tauri::tune_allocator();
    dirac_host_tauri::install_runtime();

    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("warn")),
        )
        .with_ansi(std::io::IsTerminal::is_terminal(&std::io::stderr()))
        .with_writer(|| dirac_host_tauri::Redacting(std::io::stderr()))
        .init();

    // `mut` is only needed on desktop (the proxy below).
    #[cfg_attr(not(desktop), allow(unused_mut))]
    let mut context = tauri::generate_context!();

    #[cfg(desktop)]
    let from_a_store = store::store().is_some();
    #[cfg(not(desktop))]
    let from_a_store = false;
    // Before anything asks for the app's folders.
    #[cfg(windows)]
    if from_a_store {
        let identifier = store_package::own_identifier(&context.config().identifier);
        context.config_mut().identifier = identifier;
    }

    // The uninstaller's, which opens nothing.
    #[cfg(desktop)]
    if std::env::args_os().any(|arg| arg == desktop::REMOVE_CERTIFICATE) {
        desktop::remove_browser_certificate(context.config());
        return;
    }

    // The webview must be created with the proxy already configured — windows
    // defined in tauri.conf.json are built before the setup hook runs — so the
    // saved proxy setting is resolved here, without an AppHandle.
    #[cfg(desktop)]
    {
        let proxy_url = desktop::launch_proxy_url(context.config());
        if let Some(proxy_url) = proxy_url {
            context.config_mut().app.windows[0].proxy_url = Some(proxy_url);
        }
        appearance::prepare(context.config_mut());
    }

    // On Windows the main window opens on a blank page, and goes to the app
    // once what keeps capture to the app's rules is set up
    // (`desktop::enable_media`): until then WebView2 may still hold an
    // answer an earlier build let it store.
    #[cfg(windows)]
    {
        context.config_mut().app.windows[0].url =
            tauri::WebviewUrl::External("about:blank".parse().expect("an address"));
    }

    let builder = tauri::Builder::default();

    // Must be the first plugin registered. When a second launch is attempted,
    // this fires in the already-running instance and surfaces its window
    // instead of spawning a duplicate process/tray. One that is ending does
    // not take the launch, which then waits its turn and starts the app.
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
        // The update window starts the app with this after an installation
        // that failed, when the installer had started it already.
        #[cfg(windows)]
        if argv.iter().any(|arg| arg == update_window::UPDATE_FAILED) {
            updates::tell_update_failed(app);
        }
        #[cfg(not(windows))]
        let _ = argv;
        desktop::take_second_start(app)
    }));

    #[cfg(desktop)]
    let builder = builder
        .invoke_handler(tauri::generate_handler![
            appearance::set_appearance,
            desktop::get_desktop_settings,
            desktop::set_close_to_tray_enabled,
            desktop::set_unread_badge,
            desktop::set_notification_settings,
            desktop::notification_permission,
            desktop::show_notification,
            desktop::set_notification_picture,
            desktop::show_invite_notification,
            desktop::show_sign_in_notification,
            desktop::show_call_notification,
            desktop::hide_call_notification,
            desktop::set_sends_in_hand,
            desktop::update_install_blocked,
            desktop::set_proxy_url,
            desktop::set_calls_disabled,
            desktop::restart_app,
            desktop::sso_in_app,
            desktop::page_in_app,
            desktop::browser_tabs_status,
            desktop::browser_tabs_open,
            desktop::browser_tabs_use_https,
            desktop::browser_tabs_set_enabled,
            updates::updates_item,
            updates::updates_choose,
            questions::questions,
            questions::question_shown,
            questions::question_answer,
            question_window::question_window_fits,
            media_permission::capture_begin,
            media_permission::capture_loaded,
            media_permission::capture_end,
            desktop::capture_answer,
            #[cfg(target_os = "linux")]
            pasted_files::pasted_files,
            #[cfg(target_os = "linux")]
            pasted_files::pasted_part,
            #[cfg(all(feature = "capture-probe", target_os = "macos"))]
            capture_probe::probe_note,
            #[cfg(all(feature = "capture-probe", target_os = "macos"))]
            capture_probe::probe_mock_capture,
            #[cfg(all(feature = "capture-probe", target_os = "macos"))]
            capture_probe::probe_screen_pref,
        ])
        .on_page_load(desktop::page_load)
        .on_menu_event(desktop::handle_menu_event)
        .on_tray_icon_event(desktop::handle_tray_icon_event)
        .on_window_event(desktop::handle_window_event)
        .on_permission_request(desktop::permission_request);

    #[cfg(target_os = "macos")]
    let builder = builder
        .menu(menu::menu)
        .on_web_content_process_terminate(desktop::web_content_gone);

    // The test build's screen capture probe; a release build has none.
    #[cfg(all(feature = "capture-probe", target_os = "macos"))]
    let builder = builder.plugin(capture_probe::init());

    // The backend runs in this process. The UI loads from Tauri's own
    // protocol (the Vite dev server in dev mode) and media from the
    // backend's `dirac-media` scheme; nothing listens on a port. Homeserver
    // traffic goes through the same proxy as the webview.
    #[cfg(desktop)]
    let proxy = desktop::launch_proxy_for_native().map(|url| url.to_string());
    #[cfg(not(desktop))]
    let proxy = None;
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_clipboard_manager::init());
    // Before the backend's own (plugins hear the app's events in the order
    // they were added): as the app ends, with its windows gone, it is no
    // longer the app's single instance and shows no tray icon, while the
    // backend may still wait for a session renewal to be stored. Opening
    // the app meanwhile starts it anew, which waits for this one to let go
    // of its data.
    #[cfg(desktop)]
    let builder = builder.plugin(
        tauri::plugin::Builder::<tauri::Wry>::new("dirac-ending")
            .on_event(|app, event| {
                if matches!(event, tauri::RunEvent::Exit) {
                    desktop::let_go_as_the_app_ends(app);
                }
            })
            .build(),
    );
    // The theme the app kept, for the page's first paint.
    #[cfg(desktop)]
    let builder = match appearance::kept_for_the_page() {
        Some(script) => builder.plugin(
            tauri::plugin::Builder::<tauri::Wry>::new("dirac-appearance")
                .js_init_script(script)
                .build(),
        ),
        None => builder,
    };
    let builder = builder.plugin(dirac_host_tauri::init(dirac_host_tauri::Options {
        proxy,
        no_tabs_certificate: from_a_store,
        #[cfg(windows)]
        thumbnail_worker_copy: store_package::worker_folder(),
        ..Default::default()
    }));

    // Every window showing the app stays on it.
    let builder = builder
        .plugin(dirac_lib::navigation::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        // Native HTTP client so the webview can download cross-origin media
        // (link-preview / linked images) without hitting the CORS wall.
        .plugin(tauri_plugin_http::init());

    #[cfg(desktop)]
    let builder = builder.plugin(
        tauri_plugin_window_state::Builder::default()
            .with_state_flags(
                tauri_plugin_window_state::StateFlags::all()
                    & !tauri_plugin_window_state::StateFlags::VISIBLE,
            )
            // As large as its question, in the middle of the screen.
            .with_denylist(&[question_window::LABEL])
            .build(),
    );

    let app = builder
        .setup(move |app| {
            #[cfg(desktop)]
            {
                questions::setup(app.handle());
                let away = after_restart::take(app);
                appearance::setup(app, away);
                desktop::setup(app, away)?;
            }

            #[cfg(desktop)]
            if !from_a_store {
                app.handle()
                    .plugin(tauri_plugin_updater::Builder::new().build())?;
            }

            #[cfg(desktop)]
            updates::start(app.handle());

            Ok(())
        })
        .build(context)
        .expect("error while building tauri application");

    app.run(on_run_event);
}

#[cfg_attr(not(desktop), allow(unused_variables))]
fn on_run_event(app: &tauri::AppHandle, event: tauri::RunEvent) {
    // An exit the app did not ask for (`app.exit` gives a code) waits for the
    // question when it would lose a message being prepared.
    #[cfg(target_os = "macos")]
    if let tauri::RunEvent::ExitRequested {
        code: None, api, ..
    } = &event
    {
        if desktop::hold_exit_request(app) {
            api.prevent_exit();
        } else {
            desktop::mark_ending(app);
            desktop::leave_the_screen(app);
        }
        return;
    }
    #[cfg(desktop)]
    if let tauri::RunEvent::ExitRequested { code, .. } = &event {
        desktop::mark_ending(app);
        // A restart keeps its window until the app ends: it comes back.
        if *code != Some(tauri::RESTART_EXIT_CODE) {
            desktop::leave_the_screen(app);
        }
    }
    // The plugins, and the backend with them, have heard of the end before.
    #[cfg(target_os = "macos")]
    {
        use std::sync::atomic::{AtomicBool, Ordering};
        static RESTARTS: AtomicBool = AtomicBool::new(false);
        static AWAY: AtomicBool = AtomicBool::new(false);
        match &event {
            tauri::RunEvent::ExitRequested { code, .. } => {
                RESTARTS.store(*code == Some(tauri::RESTART_EXIT_CODE), Ordering::SeqCst);
                AWAY.store(!desktop::main_window_shown(app), Ordering::SeqCst);
            }
            tauri::RunEvent::Exit if RESTARTS.load(Ordering::SeqCst) => {
                mac_restart::come_back(app, AWAY.load(Ordering::SeqCst));
            }
            _ => {}
        }
    }
    #[cfg(target_os = "macos")]
    if let tauri::RunEvent::Reopen {
        has_visible_windows: false,
        ..
    } = event
    {
        if let Err(err) = desktop::surface_main_window(app) {
            eprintln!("failed to surface window from macOS reopen event: {err}");
        }
    }
}
