//! The files and pictures the user pastes on Linux, where WebKitGTK gives the
//! page only the words of a paste: a picture on the clipboard, and a file
//! copied in a file manager, are missing from what its paste event carries.
//!
//! The page asks here for them after such an event (`pasted_files`). It gets
//! no right to read the clipboard by that: this module sees the user paste in
//! the window itself (the keys, Paste in the webview's menu), and each paste
//! lets the page ask once, shortly after. Asked at any other time, there is
//! nothing. Nor can the page name a file to read: a list of files that this
//! app itself put on the clipboard, as a page can when something is copied
//! from it, is not followed.
//!
//! The page then takes the bytes a part at a time (`pasted_part`).

use std::{
    fs::File,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::{Duration, Instant},
};

use gtk::{gdk, gio, prelude::*};
use serde::Serialize;
use webkit2gtk::{ContextMenuAction, ContextMenuExt, ContextMenuItemExt, WebViewExt};

/// How long after a paste the page may ask what it was.
const GRANT: Duration = Duration::from_secs(3);
/// How long the program that holds the clipboard may take to hand it over.
const PATIENCE: Duration = Duration::from_secs(20);
/// How long a pasted file waits for the page to go on reading it. The next
/// paste lets go of the ones it left.
const KEPT: Duration = Duration::from_secs(60);
/// The most one answer carries.
const PART: u64 = 4 * 1024 * 1024;
/// The page holds what is pasted in its memory, unlike a file picked in the
/// dialog: of one paste no more than this is taken, and the files that would
/// go past it are refused.
const LARGEST: u64 = 512 * 1024 * 1024;

/// The pictures that are taken, the first of them that is offered: programs
/// that offer several made the others from the same picture.
const PICTURES: [(&str, &str); 8] = [
    ("image/png", "png"),
    ("image/jpeg", "jpg"),
    ("image/webp", "webp"),
    ("image/gif", "gif"),
    ("image/avif", "avif"),
    ("image/bmp", "bmp"),
    ("image/tiff", "tiff"),
    ("image/svg+xml", "svg"),
];

enum Bytes {
    Picture(Vec<u8>),
    File(File),
}

struct Pasted {
    id: u64,
    size: u64,
    read_at: Instant,
    bytes: Arc<Mutex<Bytes>>,
}

#[derive(Default)]
struct State {
    /// When the user pasted, until the page asked.
    pasted_at: Option<Instant>,
    /// What was pasted and is not read to its end.
    held: Vec<Pasted>,
    last_id: u64,
}

static STATE: Mutex<State> = Mutex::new(State {
    pasted_at: None,
    held: Vec::new(),
    last_id: 0,
});

fn state() -> MutexGuard<'static, State> {
    STATE.lock().unwrap_or_else(PoisonError::into_inner)
}

impl State {
    /// The user pasted: the page may ask once.
    fn pasted(&mut self, now: Instant) {
        self.pasted_at = Some(now);
        self.held
            .retain(|one| now.duration_since(one.read_at) < KEPT);
    }

    /// Whether the page may ask now, which uses the paste up.
    fn take_paste(&mut self, now: Instant) -> bool {
        self.pasted_at
            .take()
            .is_some_and(|at| now.duration_since(at) <= GRANT)
    }

    fn hold(&mut self, bytes: Bytes, size: u64) -> u64 {
        self.last_id += 1;
        self.held.push(Pasted {
            id: self.last_id,
            size,
            read_at: Instant::now(),
            bytes: Arc::new(Mutex::new(bytes)),
        });
        self.last_id
    }

    /// The bytes of a pasted file, whose part from `start` is read now. It is
    /// let go of with its last part.
    fn reads(&mut self, id: u64, start: u64) -> Option<Arc<Mutex<Bytes>>> {
        let at = self.held.iter().position(|one| one.id == id)?;
        let one = &mut self.held[at];
        one.read_at = Instant::now();
        if start.saturating_add(PART) < one.size {
            return Some(one.bytes.clone());
        }
        Some(self.held.swap_remove(at).bytes)
    }
}

/// One pasted file, for the page to read by its ID.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PastedFile {
    id: u64,
    name: String,
    /// Empty when it is not known.
    #[serde(rename = "type")]
    media_type: String,
    size: u64,
    /// In milliseconds since the epoch.
    #[serde(skip_serializing_if = "Option::is_none")]
    modified: Option<u64>,
}

/// What a paste brought.
#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PastedFiles {
    files: Vec<PastedFile>,
    /// The names of folders and of files that cannot be read.
    refused: Vec<String>,
    /// The names of the files that go past [`LARGEST`].
    over_limit: Vec<String>,
}

/// Whether a key press pastes: Ctrl+V, Shift+Insert, or a key for it. On a
/// layout without Latin letters it is the key that has a V on another.
fn is_paste_key(keyval: gdk::keys::Key, modifiers: gdk::ModifierType, on_v: bool) -> bool {
    use gdk::keys::constants as key;
    let held = modifiers
        & (gdk::ModifierType::CONTROL_MASK
            | gdk::ModifierType::SHIFT_MASK
            | gdk::ModifierType::MOD1_MASK);
    if keyval == key::Paste {
        return true;
    }
    if held == gdk::ModifierType::SHIFT_MASK {
        return keyval == key::Insert || keyval == key::KP_Insert;
    }
    held == gdk::ModifierType::CONTROL_MASK
        && (keyval == key::v
            || keyval == key::V
            || (on_v && keyval.to_unicode().is_none_or(|c| !c.is_ascii())))
}

/// Sees the user paste in the main window from now on.
pub fn watch(window: &tauri::WebviewWindow) {
    if let Err(err) = window.with_webview(|webview| {
        let view = webview.inner();
        view.connect_key_press_event(|view, event| {
            let on_v = gdk::Keymap::for_display(&view.display()).is_some_and(|keymap| {
                keymap
                    .entries_for_keyval(*gdk::keys::constants::v)
                    .iter()
                    .any(|entry| entry.keycode() == u32::from(event.hardware_keycode()))
            });
            if is_paste_key(event.keyval(), event.state(), on_v) {
                state().pasted(Instant::now());
            }
            gtk::glib::Propagation::Proceed
        });
        view.connect_context_menu(|view, menu, _, _| {
            let paste = menu
                .items()
                .iter()
                .filter(|item| !item.is_separator())
                .position(|item| item.stock_action() == ContextMenuAction::Paste);
            if let Some(paste) = paste {
                // WebKit makes the menu of this list once this returns.
                let view = view.clone();
                gtk::glib::idle_add_local_once(move || watch_menu(&view, paste));
            }
            false
        });
    }) {
        eprintln!("pictures cannot be pasted: {err}");
    }
}

/// Sees Paste chosen in the webview's menu, which is open now: its item at
/// `paste`, separators not counted. The actions WebKit gives for its items do
/// not tell when they are used.
fn watch_menu(view: &webkit2gtk::WebView, paste: usize) {
    for menu in gtk::Menu::for_attach_widget(view) {
        let Ok(menu) = menu.downcast::<gtk::Menu>() else {
            continue;
        };
        if !menu.is_visible() {
            continue;
        }
        let item = menu
            .children()
            .into_iter()
            .filter(|item| !item.is::<gtk::SeparatorMenuItem>())
            .nth(paste)
            .and_then(|item| item.downcast::<gtk::MenuItem>().ok());
        if let Some(item) = item {
            item.connect_activate(|_| state().pasted(Instant::now()));
        }
    }
}

/// The local files of a list of addresses (`text/uri-list`).
fn paths_of(list: &str) -> Vec<PathBuf> {
    list.lines()
        .map(str::trim)
        .filter(|line| {
            line.get(..5)
                .is_some_and(|s| s.eq_ignore_ascii_case("file:"))
        })
        .filter_map(|line| gio::File::for_uri(line).path())
        .collect()
}

/// The picture to take of what is offered.
fn picture_of(offered: &[String]) -> Option<(&'static str, &'static str)> {
    PICTURES
        .into_iter()
        .find(|(kind, _)| offered.iter().any(|one| one == kind))
}

/// What the clipboard holds of `target`; runs on the main thread. GTK gives up
/// on a program that does not answer, or it stays without an answer.
async fn contents(app: &tauri::AppHandle, target: &'static str) -> Option<Contents> {
    let (tell, told) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let atom = gdk::Atom::intern(target);
        gtk::Clipboard::get(&gdk::SELECTION_CLIPBOARD).request_contents(&atom, |_, data| {
            let _ = tell.send(Contents {
                bytes: data.data(),
                targets: data
                    .targets()
                    .unwrap_or_default()
                    .iter()
                    .map(|atom| atom.name().to_string())
                    .collect(),
                ours: ours(),
            });
        });
    })
    .ok()?;
    tokio::time::timeout(PATIENCE, told).await.ok()?.ok()
}

/// Whether this app filled the clipboard. X11 can name the window of another
/// program as well, as a foreign one.
fn ours() -> bool {
    gdk::selection_owner_get(&gdk::SELECTION_CLIPBOARD)
        .is_some_and(|owner| owner.window_type() != gdk::WindowType::Foreign)
}

struct Contents {
    bytes: Vec<u8>,
    targets: Vec<String>,
    /// Whether this app filled the clipboard.
    ours: bool,
}

/// The type of a file by its name, empty when it is not known. The pictures are
/// known here, as not every system has the list the others are looked up in.
fn media_type_of(path: &Path) -> String {
    let ending = path
        .extension()
        .map(|ending| ending.to_string_lossy().to_ascii_lowercase())
        .map(|ending| match ending.as_str() {
            "jpeg" => "jpg".to_owned(),
            "tif" => "tiff".to_owned(),
            _ => ending,
        });
    if let Some((kind, _)) = PICTURES
        .into_iter()
        .find(|(_, known)| ending.as_deref() == Some(known))
    {
        return kind.to_owned();
    }
    let (kind, _) = gio::content_type_guess(Some(path), &[]);
    gio::content_type_get_mime_type(&kind)
        .filter(|kind| kind != "application/octet-stream")
        .map(|kind| kind.to_string())
        .unwrap_or_default()
}

/// Opens a copied file; its name if that cannot be pasted.
fn open(path: &Path) -> Result<(PastedFile, File), String> {
    let name = path
        .file_name()
        .unwrap_or(path.as_os_str())
        .to_string_lossy()
        .into_owned();
    let read = || {
        // A pipe or a device is not opened, which could wait for ever.
        if !std::fs::metadata(path).ok()?.is_file() {
            return None;
        }
        let file = File::open(path).ok()?;
        let about = file.metadata().ok()?;
        about.is_file().then_some((file, about))
    };
    let Some((file, about)) = read() else {
        return Err(name);
    };
    let media_type = media_type_of(path);
    Ok((
        PastedFile {
            id: 0,
            name,
            media_type,
            size: about.len(),
            modified: about
                .modified()
                .ok()
                .and_then(|at| at.duration_since(std::time::UNIX_EPOCH).ok())
                .and_then(|since| u64::try_from(since.as_millis()).ok()),
        },
        file,
    ))
}

/// Copied files, opened as long as they are no larger than a limit together.
#[derive(Default)]
struct Opened {
    files: Vec<(PastedFile, File)>,
    refused: Vec<String>,
    over_limit: Vec<String>,
}

fn open_all(paths: &[PathBuf], most: u64) -> Opened {
    let mut room = most;
    let mut all = Opened::default();
    for path in paths {
        match open(path) {
            Ok((about, file)) if about.size <= room => {
                room -= about.size;
                all.files.push((about, file));
            }
            Ok((about, _)) => all.over_limit.push(about.name),
            Err(name) => all.refused.push(name),
        }
    }
    all
}

/// What the user just pasted, if it was files or a picture. A copied file
/// comes before a picture, which some programs offer beside it.
#[tauri::command]
pub async fn pasted_files(
    app: tauri::AppHandle,
    webview: tauri::Webview,
) -> Result<PastedFiles, String> {
    let mut pasted = PastedFiles::default();
    if webview.label() != crate::desktop::MAIN_WINDOW_LABEL || !state().take_paste(Instant::now()) {
        return Ok(pasted);
    }
    let Some(offered) = contents(&app, "TARGETS").await else {
        return Ok(pasted);
    };
    if offered.targets.iter().any(|one| one == "text/uri-list") {
        if let Some(list) = contents(&app, "text/uri-list")
            .await
            .filter(|list| !list.ours)
        {
            let paths = paths_of(&String::from_utf8_lossy(&list.bytes));
            let opened = tauri::async_runtime::spawn_blocking(move || open_all(&paths, LARGEST))
                .await
                .map_err(|err| err.to_string())?;
            for (about, file) in opened.files {
                let id = state().hold(Bytes::File(file), about.size);
                pasted.files.push(PastedFile { id, ..about });
            }
            pasted.refused = opened.refused;
            pasted.over_limit = opened.over_limit;
        }
    }
    // Copied files never give way to a picture beside them.
    if !(pasted.files.is_empty() && pasted.refused.is_empty() && pasted.over_limit.is_empty()) {
        return Ok(pasted);
    }
    if let Some((media_type, ending)) = picture_of(&offered.targets) {
        let picture = contents(&app, media_type).await.map(|held| held.bytes);
        if let Some(bytes) = picture.filter(|bytes| !bytes.is_empty()) {
            let size = bytes.len() as u64;
            pasted.files.push(PastedFile {
                id: state().hold(Bytes::Picture(bytes), size),
                name: format!("image.{ending}"),
                media_type: media_type.to_owned(),
                size,
                modified: None,
            });
        }
    }
    Ok(pasted)
}

/// The bytes of a pasted file from `start`, at most [`PART`] of them.
#[tauri::command]
pub async fn pasted_part(
    webview: tauri::Webview,
    id: u64,
    start: u64,
) -> Result<tauri::ipc::Response, String> {
    let bytes = (webview.label() == crate::desktop::MAIN_WINDOW_LABEL)
        .then(|| state().reads(id, start))
        .flatten()
        .ok_or_else(|| "the pasted file is gone".to_owned())?;
    tauri::async_runtime::spawn_blocking(move || {
        part_of(
            &mut bytes.lock().unwrap_or_else(PoisonError::into_inner),
            start,
        )
    })
    .await
    .map_err(|err| err.to_string())?
    .map(tauri::ipc::Response::new)
    .map_err(|err| format!("the pasted file cannot be read: {err}"))
}

fn part_of(bytes: &mut Bytes, start: u64) -> std::io::Result<Vec<u8>> {
    match bytes {
        Bytes::Picture(all) => {
            let from = usize::try_from(start).unwrap_or(usize::MAX).min(all.len());
            let to = from.saturating_add(PART as usize).min(all.len());
            Ok(all[from..to].to_vec())
        }
        Bytes::File(file) => {
            file.seek(SeekFrom::Start(start))?;
            let mut part = Vec::new();
            file.take(PART.min(LARGEST.saturating_sub(start)))
                .read_to_end(&mut part)?;
            Ok(part)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use gdk::{keys::constants as key, ModifierType as Held};

    fn empty() -> State {
        State::default()
    }

    #[test]
    fn a_paste_lets_the_page_ask_once_and_soon() {
        let now = Instant::now();
        let mut state = empty();
        assert!(!state.take_paste(now), "nobody pasted");
        state.pasted(now);
        assert!(state.take_paste(now + Duration::from_secs(1)));
        assert!(!state.take_paste(now + Duration::from_secs(1)), "once");
        state.pasted(now);
        assert!(!state.take_paste(now + GRANT + Duration::from_secs(1)));
        assert!(!state.take_paste(now), "late asking uses it up as well");
    }

    #[test]
    fn the_keys_that_paste() {
        let control = Held::CONTROL_MASK;
        // Caps Lock and Num Lock change nothing.
        let locks = Held::LOCK_MASK | Held::MOD2_MASK;
        assert!(is_paste_key(key::v, control, true));
        assert!(is_paste_key(key::V, control | locks, true));
        assert!(is_paste_key(key::Insert, Held::SHIFT_MASK, false));
        assert!(is_paste_key(key::Paste, Held::empty(), false));
        // The key of V on a Russian layout, and another one there.
        assert!(is_paste_key(key::Cyrillic_em, control, true));
        assert!(!is_paste_key(key::Cyrillic_es, control, false));
        // The key that has a V on some other layout writes a K here.
        assert!(!is_paste_key(key::k, control, true));
        assert!(!is_paste_key(key::v, Held::empty(), true));
        assert!(!is_paste_key(key::v, control | Held::MOD1_MASK, true));
        assert!(!is_paste_key(key::Insert, control, false));
        assert!(!is_paste_key(key::c, control, false));
    }

    #[test]
    fn only_local_files_are_taken_of_a_list() {
        let list = "# copied\r\nfile:///tmp/a%20b.png\r\nhttps://example.org/c.png\r\nFILE:///tmp/d.png\r\nsmb://box/e.png\r\n\r\n";
        assert_eq!(
            paths_of(list),
            [PathBuf::from("/tmp/a b.png"), PathBuf::from("/tmp/d.png")]
        );
    }

    #[test]
    fn one_picture_is_taken_of_several_offered() {
        let of = |offered: &[&str]| {
            let offered: Vec<_> = offered.iter().map(|one| (*one).to_owned()).collect();
            picture_of(&offered).map(|(kind, _)| kind)
        };
        assert_eq!(
            of(&["text/html", "image/jpeg", "image/png"]),
            Some("image/png")
        );
        assert_eq!(of(&["image/webp"]), Some("image/webp"));
        assert_eq!(of(&["text/html", "text/plain"]), None);
    }

    #[test]
    fn a_file_is_read_in_parts_and_let_go_of_with_the_last() {
        let dir = std::env::temp_dir().join(format!("dirac-pasted-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("Map.JPEG");
        let whole: Vec<u8> = (0..PART + 5).map(|n| (n % 251) as u8).collect();
        std::fs::write(&path, &whole).unwrap();
        let (about, file) = open(&path).unwrap();
        assert_eq!(about.name, "Map.JPEG");
        assert_eq!(about.media_type, "image/jpeg");
        assert_eq!(about.size, PART + 5);
        assert_eq!(
            open(&dir).unwrap_err(),
            dir.file_name().unwrap().to_string_lossy()
        );
        assert_eq!(open(&dir.join("gone.png")).unwrap_err(), "gone.png");

        let mut state = empty();
        let id = state.hold(Bytes::File(file), about.size);
        let mut read = Vec::new();
        for start in [0, PART] {
            let bytes = state.reads(id, start).unwrap();
            read.extend(part_of(&mut bytes.lock().unwrap(), start).unwrap());
        }
        assert!(read == whole);
        assert!(state.reads(id, 0).is_none());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_files_of_a_paste_are_counted_together() {
        let dir = std::env::temp_dir().join(format!("dirac-pasted-all-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut paths: Vec<_> = [("a", 4), ("b", 5), ("c", 3), ("d", 1)]
            .into_iter()
            .map(|(name, size)| {
                let path = dir.join(name);
                std::fs::write(&path, vec![0; size]).unwrap();
                path
            })
            .collect();
        paths.push(dir.join("gone"));
        let opened = open_all(&paths, 8);
        let taken: Vec<_> = opened
            .files
            .iter()
            .map(|(about, _)| about.name.as_str())
            .collect();
        assert_eq!(taken, ["a", "c", "d"]);
        assert_eq!(opened.over_limit, ["b"]);
        assert_eq!(opened.refused, ["gone"]);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_paste_ends_no_file_that_is_still_read() {
        let mut state = empty();
        let id = state.hold(Bytes::Picture(vec![1; 8]), 2 * PART);
        let now = Instant::now();
        state.pasted(now);
        assert!(state.reads(id, 0).is_some());
        state.pasted(now + KEPT + Duration::from_secs(1));
        assert!(state.reads(id, 0).is_none());
    }
}
