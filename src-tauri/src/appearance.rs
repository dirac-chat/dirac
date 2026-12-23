//! How the app's windows look around and before the page: the window's and
//! the webview's background, and the theme of what the system draws for them
//! (the title bar), in the theme the page shows, from the first frame of a
//! start on.
//!
//! The page says which theme it shows, and which it would show under the
//! other system theme, whenever it applies one (`set_appearance`). The app
//! keeps that for the next start, when the page's own storage cannot be read
//! yet: the main window is built hidden, takes the theme's colors, and only
//! then shows. A start with nothing kept cannot know the theme, so its
//! window stays hidden until the page has said it.

use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex, OnceLock,
    },
    time::Duration,
};

use serde::{Deserialize, Serialize};
use tauri::{window::Color, AppHandle, Manager, Runtime, Theme, WebviewWindow};

/// The page's background in each theme: `Background.Container` in
/// `web/folds/src/theme/color.css.ts`, which `web/index.html` paints first.
const LIGHT_BACKGROUND: Color = Color(0xf7, 0xf7, 0xf7, 0xff);
const DARK_BACKGROUND: Color = Color(0x1c, 0x1c, 0x1c, 0xff);

/// Where the app keeps the page's preference, in its configuration folder.
const FILE: &str = "appearance.json";

const MAIN_WINDOW_LABEL: &str = "main";

/// How long a start with nothing kept waits for the page to say its theme
/// before it shows the window in the system's: a page that never comes up
/// must not leave the app without a window.
const PAGE_WAIT: Duration = Duration::from_secs(5);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Light,
    Dark,
}

impl Kind {
    fn background(self) -> Color {
        match self {
            Kind::Light => LIGHT_BACKGROUND,
            Kind::Dark => DARK_BACKGROUND,
        }
    }

    fn theme(self) -> Theme {
        match self {
            Kind::Light => Theme::Light,
            Kind::Dark => Theme::Dark,
        }
    }
}

/// The page's theme under each of the system's. Both are the same when the
/// user chose one; by default the page follows the system.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Preference {
    when_light: Kind,
    when_dark: Kind,
}

impl Default for Preference {
    fn default() -> Self {
        Self {
            when_light: Kind::Light,
            when_dark: Kind::Dark,
        }
    }
}

impl Preference {
    /// The theme whatever the system's is, if there is one.
    fn fixed(self) -> Option<Kind> {
        (self.when_light == self.when_dark).then_some(self.when_light)
    }

    fn under(self, system_dark: bool) -> Kind {
        if system_dark {
            self.when_dark
        } else {
            self.when_light
        }
    }
}

/// What the app keeps between starts.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Stored {
    #[serde(default)]
    preference: Preference,
    /// The theme the page showed last: the start's first guess, before the
    /// system's theme can be asked.
    #[serde(default)]
    shown: Option<Kind>,
}

/// What the app kept, if it kept the theme a page showed: a file without
/// one (even one that reads, such as `{}`) says nothing about this start.
fn read(path: &Path) -> Option<Stored> {
    fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Stored>(&bytes).ok())
        .filter(|stored| stored.shown.is_some())
}

/// Read before the app is built, for its main window's configuration.
static AT_START: OnceLock<Option<Stored>> = OnceLock::new();

struct Appearance {
    stored: Mutex<Stored>,
    path: Option<PathBuf>,
    /// The theme the app set for its windows (None: the system's).
    theme: Mutex<Option<Kind>>,
    /// Whether the main window is still hidden, waiting for the page to say
    /// its theme.
    waiting: AtomicBool,
}

/// Before the app is built (main.rs): the main window is built hidden, in
/// the theme the user chose and with the background the page showed last.
/// Mirrors Tauri's `app_config_dir` (`config_dir()/{identifier}`), which
/// needs an `AppHandle`.
pub fn prepare(config: &mut tauri::Config) {
    let kept = dirs::config_dir().and_then(|dir| read(&dir.join(&config.identifier).join(FILE)));
    AT_START.set(kept).ok();
    let stored = kept.unwrap_or_default();
    let fixed = stored.preference.fixed();
    if let Some(window) = config.app.windows.first_mut() {
        window.visible = false;
        window.theme = fixed.map(Kind::theme);
        window.background_color = Some(fixed.or(stored.shown).unwrap_or(Kind::Light).background());
    }
}

/// What tells the app's page, before it paints, the theme kept from the last
/// start (`web/index.html`): the webview writes the page's own storage to
/// disk late, and may have lost the theme chosen just before the app ended.
/// None with nothing kept.
pub fn kept_for_the_page() -> Option<String> {
    let kept = AT_START.get().copied().flatten()?;
    Some(page_script(kept.preference))
}

fn page_script(preference: Preference) -> String {
    let kept = serde_json::to_string(&preference).expect("two words");
    format!("window.__diracKeptTheme = {kept};")
}

/// The same for a page of a window opened later, whose theme is the one the
/// app's page shows by then.
pub fn now_for_the_page<R: Runtime>(app: &AppHandle<R>) -> Option<String> {
    let state = app.try_state::<Appearance>()?;
    let stored = *state.stored.lock().unwrap_or_else(|p| p.into_inner());
    stored.shown?;
    // In the place of what the app's start put there.
    Some(format!(
        "Object.defineProperty(window, '__diracKeptTheme', {{ value: {} }});",
        serde_json::to_string(&stored.preference).expect("two words")
    ))
}

/// First in the setup hook: the main window takes the colors of the theme the
/// page is about to show, then shows. With nothing kept from an earlier
/// start only the page knows that theme (its own storage holds the user's
/// choice), so the window shows when the page has said it (`set_appearance`),
/// or after `PAGE_WAIT` in the system's.
/// One that starts with its window `away` leaves it so.
pub fn setup<R: Runtime>(app: &tauri::App<R>, away: bool) {
    let kept = AT_START.get().copied().flatten();
    let stored = kept.unwrap_or_default();
    let fixed = stored.preference.fixed();
    app.manage(Appearance {
        stored: Mutex::new(stored),
        path: app.path().app_config_dir().ok().map(|dir| dir.join(FILE)),
        theme: Mutex::new(fixed),
        waiting: AtomicBool::new(kept.is_none() && !away),
    });
    let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) else {
        return;
    };
    let kind = fixed.unwrap_or_else(|| stored.preference.under(system_dark(&window)));
    if let Err(err) = window.set_background_color(Some(kind.background())) {
        eprintln!("failed to set the window's background: {err}");
    }
    if away {
        return;
    }
    if kept.is_some() {
        if let Err(err) = window.show() {
            eprintln!("failed to show the window: {err}");
        }
        return;
    }
    let app = app.handle().clone();
    std::thread::spawn(move || {
        std::thread::sleep(PAGE_WAIT);
        show_waiting(&app);
    });
}

/// Shows the main window if it still waits for the page's theme.
fn show_waiting<R: Runtime>(app: &AppHandle<R>) {
    let Some(state) = app.try_state::<Appearance>() else {
        return;
    };
    if !state.waiting.swap(false, Ordering::SeqCst) {
        return;
    }
    let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) else {
        return;
    };
    if let Err(err) = window.show() {
        eprintln!("failed to show the window: {err}");
    }
}

/// The theme and background for a window the app opens later.
pub fn for_new_window<R: Runtime>(app: &AppHandle<R>) -> (Option<Theme>, Color) {
    let Some(state) = app.try_state::<Appearance>() else {
        return (None, LIGHT_BACKGROUND);
    };
    let theme = *state.theme.lock().unwrap_or_else(|p| p.into_inner());
    let shown = state.stored.lock().unwrap_or_else(|p| p.into_inner()).shown;
    (
        theme.map(Kind::theme),
        theme.or(shown).unwrap_or(Kind::Light).background(),
    )
}

/// The page applied a theme: `dark` is the one it shows, `when_light` and
/// `when_dark` the ones it shows under each system theme. Every window takes
/// its background, the system draws them in it when it does not depend on
/// the system's (when it does, the system's own stays, so the page and the
/// system never decide by each other), and the next start begins in it.
#[tauri::command]
pub fn set_appearance<R: Runtime>(
    app: AppHandle<R>,
    when_light: Kind,
    when_dark: Kind,
    dark: bool,
) -> Result<(), String> {
    let Some(state) = app.try_state::<Appearance>() else {
        return Ok(());
    };
    let preference = Preference {
        when_light,
        when_dark,
    };
    let shown = if dark { Kind::Dark } else { Kind::Light };
    let windows = app.webview_windows();
    {
        let mut theme = state.theme.lock().unwrap_or_else(|p| p.into_inner());
        if *theme != preference.fixed() {
            *theme = preference.fixed();
            for window in windows.values() {
                if let Err(err) = window.set_theme(theme.map(Kind::theme)) {
                    eprintln!(
                        "failed to set the theme of window {}: {err}",
                        window.label()
                    );
                }
            }
        }
    }
    for window in windows.values() {
        if let Err(err) = window.set_background_color(Some(shown.background())) {
            eprintln!(
                "failed to set the background of window {}: {err}",
                window.label()
            );
        }
    }
    // The main window of a start with nothing kept waited for this.
    show_waiting(&app);
    let next = Stored {
        preference,
        shown: Some(shown),
    };
    let mut stored = state.stored.lock().unwrap_or_else(|p| p.into_inner());
    if *stored != next {
        *stored = next;
        if let Some(path) = &state.path {
            let bytes = serde_json::to_vec(&next).map_err(|err| err.to_string())?;
            if let Some(dir) = path.parent() {
                fs::create_dir_all(dir).map_err(|err| err.to_string())?;
            }
            fs::write(path, bytes).map_err(|err| format!("keeping the appearance: {err}"))?;
        }
    }
    Ok(())
}

/// Whether the system's theme is dark, as the webview sees it.
///
/// WebKitGTK takes it from GTK's settings, which the toolkit has set from
/// the desktop's preference (the settings portal) by the time the window
/// exists: the dark preference, or a dark theme's name.
#[cfg(target_os = "linux")]
fn system_dark<R: Runtime>(_: &WebviewWindow<R>) -> bool {
    use gtk::prelude::ObjectExt;
    let dark_name =
        |name: &str| name.ends_with("-dark") || name.ends_with("-Dark") || name.ends_with(":dark");
    if let Some(settings) = gtk::Settings::default() {
        if settings.property::<bool>("gtk-application-prefer-dark-theme")
            || settings
                .property::<Option<String>>("gtk-theme-name")
                .is_some_and(|name| dark_name(&name))
        {
            return true;
        }
    }
    std::env::var("GTK_THEME").is_ok_and(|name| dark_name(&name))
}

/// The window was built without a theme of its own, so it reports the
/// system's (WebView2 and WKWebView follow it).
#[cfg(not(target_os = "linux"))]
fn system_dark<R: Runtime>(window: &WebviewWindow<R>) -> bool {
    window.theme().is_ok_and(|theme| theme == Theme::Dark)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_chosen_theme_is_fixed_and_the_default_follows_the_system() {
        let system = Preference::default();
        assert_eq!(system.fixed(), None);
        assert_eq!(system.under(true), Kind::Dark);
        assert_eq!(system.under(false), Kind::Light);
        let dark = Preference {
            when_light: Kind::Dark,
            when_dark: Kind::Dark,
        };
        assert_eq!(dark.fixed(), Some(Kind::Dark));
        assert_eq!(dark.under(false), Kind::Dark);
    }

    #[test]
    fn what_is_kept_reads_back_and_anything_else_is_nothing_kept() {
        let dir = std::env::temp_dir().join(format!("dirac-appearance-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(FILE);
        let kept = Stored {
            preference: Preference {
                when_light: Kind::Light,
                when_dark: Kind::Light,
            },
            shown: Some(Kind::Light),
        };
        fs::write(&path, serde_json::to_vec(&kept).unwrap()).unwrap();
        assert_eq!(read(&path), Some(kept));
        assert_eq!(
            String::from_utf8(fs::read(&path).unwrap()).unwrap(),
            r#"{"preference":{"whenLight":"light","whenDark":"light"},"shown":"light"}"#
        );
        for text in [
            "",
            "{",
            "[]",
            "{}",
            r#"{"preference":{"whenLight":"dark","whenDark":"dark"}}"#,
            r#"{"preference":{"whenLight":"blue"}}"#,
        ] {
            fs::write(&path, text).unwrap();
            assert_eq!(read(&path), None, "{text}");
        }
        assert_eq!(read(&dir.join("missing.json")), None);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_page_is_told_the_theme_kept() {
        assert_eq!(
            page_script(Preference {
                when_light: Kind::Dark,
                when_dark: Kind::Dark,
            }),
            r#"window.__diracKeptTheme = {"whenLight":"dark","whenDark":"dark"};"#
        );
        let page = include_str!("../../web/index.html");
        assert!(page.contains("window.__diracKeptTheme"));
    }

    fn hex(Color(r, g, b, _): Color) -> String {
        format!("#{r:02X}{g:02X}{b:02X}")
    }

    /// The first `Container` value after `marker` in `text`.
    fn container_after(text: &str, marker: &str) -> String {
        let from = text
            .find(marker)
            .unwrap_or_else(|| panic!("{marker} missing"));
        let rest = &text[from..];
        let start = rest.find("Container: \"").unwrap() + "Container: \"".len();
        rest[start..start + 7].to_owned()
    }

    #[test]
    fn the_backgrounds_are_the_pages() {
        let colors = include_str!("../../web/folds/src/theme/color.css.ts");
        assert_eq!(
            container_after(colors, "createGlobalTheme(`.${lightTheme}`"),
            hex(LIGHT_BACKGROUND)
        );
        assert_eq!(
            container_after(colors, "createGlobalTheme(`.${darkTheme}`"),
            hex(DARK_BACKGROUND)
        );
        let page = include_str!("../../web/index.html").to_uppercase();
        assert!(
            page.contains(&format!(":ROOT {{ BACKGROUND: {};", hex(LIGHT_BACKGROUND))),
            "web/index.html paints another light background first"
        );
        assert!(
            page.contains(&format!(
                ":ROOT.DARK-THEME {{ BACKGROUND: {};",
                hex(DARK_BACKGROUND)
            )),
            "web/index.html paints another dark background first"
        );
    }
}
