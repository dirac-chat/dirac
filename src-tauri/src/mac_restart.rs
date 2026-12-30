//! How the app comes back after a restart on macOS: a small program of the
//! system waits until this copy is gone, and only then opens the app again.
//!
//! Tauri's own restart opens the new copy first and ends this one afterwards.
//! For that moment macOS has two of them, and the Dock, whose icon belongs to
//! the first, gives the second an icon of its own beside the one the user
//! keeps there, until it is quit.
//!
//! Whatever is in the way of this, the app restarts in Tauri's way.

use std::{
    ffi::{OsStr, OsString},
    io,
    os::unix::process::CommandExt,
    path::Path,
    process::{Command, Stdio},
};

/// Waits for the process `$1` to end, 15 s at most, and opens the app `$2`
/// with `$3`, behind the others if `$4` says anything, passing on the other
/// arguments. An app that does not open is tried again, and then its program
/// is run as it is.
const WAIT_AND_OPEN: &str = r#"
old=$1 app=$2 open=$3 behind=$4
shift 4
tries=0
while kill -0 "$old" 2>/dev/null && [ "$tries" -lt 300 ]; do
  sleep 0.05
  tries=$((tries + 1))
done
for pause in 0 1 2; do
  sleep "$pause"
  "$open" -n ${behind:+-g} "$app" --args "$@" && exit 0
done
name=$(/usr/bin/plutil -extract CFBundleExecutable raw "$app/Contents/Info.plist" 2>/dev/null) ||
  name=Dirac
exec "$app/Contents/MacOS/$name" "$@"
"#;

/// The app that `program` is in: `Dirac.app` for
/// `Dirac.app/Contents/MacOS/Dirac`. None outside an app, and for one that
/// macOS runs from a place it made for this run alone, which may go with it.
fn app_of(program: &Path) -> Option<&Path> {
    let folder = program.parent()?;
    let contents = folder.parent()?;
    let app = contents.parent()?;
    let is_app = folder.file_name() == Some(OsStr::new("MacOS"))
        && contents.file_name() == Some(OsStr::new("Contents"));
    let for_this_run = app
        .components()
        .any(|part| part.as_os_str() == "AppTranslocation");
    (is_app && !for_this_run).then_some(app)
}

/// Starts the program that opens `app` with `open` once the process `old` is
/// gone, `behind` the other apps or in front of them.
fn open_after(
    old: u32,
    app: &Path,
    open: &str,
    behind: bool,
    arguments: impl IntoIterator<Item = OsString>,
) -> io::Result<()> {
    Command::new("/bin/sh")
        .args(["-c", WAIT_AND_OPEN, "dirac-restart"])
        .arg(old.to_string())
        .arg(app)
        .arg(open)
        .arg(if behind { "behind" } else { "" })
        .args(arguments)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        // Not ended with this one.
        .process_group(0)
        .spawn()
        .map(|_| ())
}

/// The last thing a restart does, once all that ends with the app has ended:
/// has the app opened again, and ends this copy. Returns where that cannot
/// be, for Tauri to restart it.
///
/// A window that was `away` stays so and takes the front from nobody. One
/// that was open comes back in front: with this copy gone, macOS has put
/// another app there, which the new one could not take it from by itself.
#[cfg(target_os = "macos")]
pub(crate) fn come_back(app: &tauri::AppHandle, away: bool) {
    use tauri::Manager;

    let env = app.env();
    let Ok(program) = tauri::process::current_binary(&env) else {
        return;
    };
    let Some(bundle) = app_of(&program) else {
        return;
    };
    let arguments = env.args_os.iter().skip(1).cloned();
    match open_after(std::process::id(), bundle, "/usr/bin/open", away, arguments) {
        Ok(()) => {
            app.cleanup_before_exit();
            std::process::exit(0);
        }
        Err(error) => eprintln!("the app restarts before this copy has ended: {error}"),
    }
}

#[cfg(test)]
mod tests {
    use std::{
        fs,
        os::unix::fs::PermissionsExt,
        path::PathBuf,
        time::{Duration, Instant},
    };

    use super::*;

    #[test]
    fn only_an_app_that_stays_is_opened_again() {
        let app = |program: &str| app_of(Path::new(program)).map(Path::to_owned);
        for place in [
            "/Applications/Dirac.app",
            "/Users/me/Applications/My Dirac.app",
        ] {
            assert_eq!(
                app(&format!("{place}/Contents/MacOS/Dirac")),
                Some(PathBuf::from(place))
            );
        }
        assert_eq!(app("/src/target/debug/dirac"), None);
        assert_eq!(app("/Dirac"), None);
        assert_eq!(
            app("/private/var/folders/a/T/AppTranslocation/B/d/Dirac.app/Contents/MacOS/Dirac"),
            None
        );
    }

    fn program(path: &Path, script: &str) {
        fs::write(path, format!("#!/bin/sh\n{script}\n")).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
    }

    fn eventually(what: &str, done: impl Fn() -> bool) {
        let began = Instant::now();
        while !done() {
            assert!(began.elapsed() < Duration::from_secs(20), "{what}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// It is opened once the old one is gone and not before, with the same
    /// arguments; and where opening fails, its program runs.
    #[test]
    fn the_app_comes_back_once_the_old_one_is_gone() {
        for opens in [true, false] {
            let dir =
                std::env::temp_dir().join(format!("dirac restart {opens} {}", std::process::id()));
            let app = dir.join("Dirac.app");
            fs::create_dir_all(app.join("Contents/MacOS")).unwrap();
            let (open, said, ran) = (dir.join("open"), dir.join("said"), dir.join("ran"));
            // Written whole, then put in place: a look never finds half.
            let say = |to: &Path| {
                format!(
                    "printf '%s\\n' \"$@\" > '{0}.part'; mv '{0}.part' '{0}'",
                    to.display()
                )
            };
            program(
                &open,
                &format!("{}; exit {}", say(&said), i32::from(!opens)),
            );
            program(&app.join("Contents/MacOS/Dirac"), &say(&ran));

            let mut old = Command::new("sleep").arg("60").spawn().unwrap();
            let arguments = ["--flag", "two words", "$HOME"].map(OsString::from);
            open_after(old.id(), &app, open.to_str().unwrap(), opens, arguments).unwrap();
            std::thread::sleep(Duration::from_millis(400));
            assert!(!said.exists(), "opened beside the old one");
            old.kill().unwrap();
            old.wait().unwrap();
            eventually("the app is not opened", || said.exists());
            assert_eq!(
                fs::read_to_string(&said).unwrap(),
                format!(
                    "-n\n{}{}\n--args\n--flag\ntwo words\n$HOME\n",
                    if opens { "-g\n" } else { "" },
                    app.display()
                )
            );
            if !opens {
                eventually("the program does not run", || ran.exists());
                assert_eq!(
                    fs::read_to_string(&ran).unwrap(),
                    "--flag\ntwo words\n$HOME\n"
                );
            }
            assert_eq!(ran.exists(), !opens);
            fs::remove_dir_all(dir).unwrap();
        }
    }
}
