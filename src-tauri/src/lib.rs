#[cfg(mobile)]
#[tauri::mobile_entry_point]
pub fn run() {
    let port = 44548;
    let mut context = tauri::generate_context!();

    let url = format!("http://localhost:{}", port).parse().unwrap();
    context.config_mut().app.windows[0].url = tauri::WebviewUrl::External(url);

    tauri::Builder::default()
        .plugin(tauri_plugin_localhost::Builder::new(port).build())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .run(context)
        .expect("error while running tauri application");
}
