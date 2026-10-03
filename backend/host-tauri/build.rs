const COMMANDS: &[&str] = &["connect", "send", "stage"];

fn main() {
    tauri_plugin::Builder::new(COMMANDS).build();
}
