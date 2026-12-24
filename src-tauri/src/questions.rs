//! What the app asks or tells in Dirac's own look: about updates, before a
//! quit or restart that would lose a message, and as its window closes. A question shows in the views it was
//! asked in: the app's window, a browser tab, or, asked from the tray while
//! the window is away, a small window of its own (`question_window`). One
//! answer closes it in all of them.
//!
//! An answer names the question and the revision of its words that was on
//! the screen, so that what is accepted is what was shown. A page says that
//! it shows a question; without that word in time (a page that did not load,
//! is broken, or older than this) the system's message box asks instead
//! (`message_box`), so there is always a way to answer.

use std::{
    sync::{Mutex, MutexGuard, PoisonError},
    time::Duration,
};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::oneshot;

use crate::{
    desktop,
    message_box::{self, Manner, Question},
    question_window,
};

const CHANGED_EVENT: &str = "questions-changed";

/// How long a page has to show a question someone just asked for there.
const PAGE_PATIENCE: Duration = Duration::from_secs(4);
/// The same for the small window, which is made for it.
const SMALL_PATIENCE: Duration = Duration::from_secs(10);
/// And for the window's page when nobody waits: it may be starting.
const UNASKED_PATIENCE: Duration = Duration::from_secs(20);

/// Where a question shows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum View {
    /// The app's window.
    Window,
    /// The small window of the tray's questions.
    Small,
    /// A browser tab, by the name its page gave itself.
    Tab(String),
}

impl View {
    fn name(&self) -> &str {
        match self {
            Self::Window => "window",
            Self::Small => question_window::LABEL,
            Self::Tab(name) => name,
        }
    }

    /// The view a name of the page's stands for: only a window of the app is
    /// `window` or the small window, which `from_window` says.
    pub(crate) fn of(from_window: Option<&str>, name: Option<&str>) -> Option<Self> {
        match from_window {
            Some(question_window::LABEL) => Some(Self::Small),
            Some(_) => Some(Self::Window),
            None => name
                .filter(|name| dirac_host_tauri::browser::is_tab_name(name))
                .filter(|name| ![Self::Window.name(), Self::Small.name()].contains(name))
                .map(|name| Self::Tab(name.to_owned())),
        }
    }

    fn patience(&self) -> Duration {
        match self {
            Self::Small => SMALL_PATIENCE,
            Self::Window | Self::Tab(_) => PAGE_PATIENCE,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Kind {
    /// Under way, and nothing to answer yet.
    Busy,
    /// To be read, and answered if it has two buttons.
    Plain,
    /// The same about something that failed or would be lost.
    Warning,
}

/// What a question says.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub(crate) struct Words {
    pub(crate) kind: Kind,
    pub(crate) title: String,
    pub(crate) text: Option<String>,
    /// The notes of a release, as its changelog has them.
    pub(crate) notes: Option<String>,
    /// What the system's box says in their place: it does not scroll.
    #[serde(skip)]
    pub(crate) notes_in_box: Option<String>,
    /// The button that says yes; none for what is only to be read.
    pub(crate) yes: Option<String>,
    /// A button for something else than yes and no.
    pub(crate) also: Option<String>,
    pub(crate) no: String,
    /// It follows at once from what the person did, for which Enter then
    /// says yes; otherwise a key pressed for something else says nothing.
    pub(crate) enter: bool,
    /// The share of what is under way that is done, when known.
    pub(crate) progress: Option<f64>,
}

impl Words {
    /// Something under way.
    pub(crate) fn busy(title: impl Into<String>, no: &str) -> Self {
        Self {
            kind: Kind::Busy,
            title: title.into(),
            text: None,
            notes: None,
            notes_in_box: None,
            yes: None,
            also: None,
            no: no.to_owned(),
            enter: false,
            progress: None,
        }
    }

    /// Something to read.
    pub(crate) fn tell(kind: Kind, title: impl Into<String>, text: impl Into<String>) -> Self {
        Self {
            kind,
            title: title.into(),
            text: Some(text.into()),
            notes: None,
            notes_in_box: None,
            yes: None,
            also: None,
            no: "OK".to_owned(),
            enter: false,
            progress: None,
        }
    }

    /// The system's message box with these words.
    fn boxed(&self, id: u64) -> Question {
        Question {
            title: self.title.clone(),
            message: [&self.text, &self.notes_in_box]
                .into_iter()
                .filter_map(|part| part.as_deref())
                .collect::<Vec<_>>()
                .join("\n\n"),
            warning: self.kind == Kind::Warning,
            buttons: match &self.yes {
                Some(yes) => [Some(yes), self.also.as_ref(), Some(&self.no)]
                    .into_iter()
                    .flatten()
                    .cloned()
                    .collect(),
                None => Vec::new(),
            },
            id,
        }
    }
}

/// A question as the pages get it.
#[derive(Serialize, Clone)]
struct Told {
    id: u64,
    rev: u64,
    views: Vec<String>,
    /// It was answered with yes, and what follows is under way.
    answered: bool,
    #[serde(flatten)]
    words: Words,
}

/// Everything that is open. A page says `seq` back once it shows it.
#[derive(Serialize, Clone)]
pub struct AllTold {
    seq: u64,
    questions: Vec<Told>,
}

/// What was answered.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Pick {
    Yes,
    Also,
    No,
}

impl Pick {
    fn of(yes: bool, also: bool) -> Self {
        match (yes, also) {
            (true, _) => Self::Yes,
            (false, true) => Self::Also,
            (false, false) => Self::No,
        }
    }
}

struct Shown {
    view: View,
    /// The state from which on the view is to show the question.
    since: u64,
    seen: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Boxed {
    No,
    /// To be asked in the system's box, once there is something to answer.
    Wanted,
    /// The box is open, and says this revision.
    Open(u64),
}

struct Open {
    id: u64,
    rev: u64,
    words: Words,
    views: Vec<Shown>,
    boxed: Boxed,
    /// Nobody waits for it: the system's box does not take the keyboard.
    unasked: bool,
    /// Takes the answer, and the revision it was given to.
    answer: Option<oneshot::Sender<(Pick, u64)>>,
    answered: Option<oneshot::Receiver<(Pick, u64)>>,
}

/// The questions that are open. Only the decisions: the rest of this module
/// acts on them.
#[derive(Default)]
struct Desk {
    /// Rises with every change.
    seq: u64,
    open: Vec<Open>,
}

impl Desk {
    fn find(&mut self, id: u64) -> Option<&mut Open> {
        self.open.iter_mut().find(|one| one.id == id)
    }

    fn ask(&mut self, words: Words) -> u64 {
        self.seq += 1;
        let (answer, answered) = oneshot::channel();
        self.open.push(Open {
            id: self.seq,
            rev: self.seq,
            words,
            views: Vec::new(),
            boxed: Boxed::No,
            unasked: false,
            answer: Some(answer),
            answered: Some(answered),
        });
        self.seq
    }

    /// Shows a question in one more view, or there again. Says the state
    /// from which on the view must have it.
    fn show_in(&mut self, id: u64, view: View) -> Option<u64> {
        self.seq += 1;
        let since = self.seq;
        let one = self.find(id)?;
        one.views.retain(|shown| shown.view != view);
        one.views.push(Shown {
            view,
            since,
            seen: false,
        });
        Some(since)
    }

    /// A view shows what was open at `seq`.
    fn seen(&mut self, view: &View, seq: u64) {
        for one in &mut self.open {
            for shown in &mut one.views {
                if shown.view == *view && shown.since <= seq {
                    shown.seen = true;
                }
            }
        }
    }

    /// The time a view had to show a question is over. Whether it did not:
    /// the question is then taken from it, for the system's box.
    fn too_late(&mut self, id: u64, view: &View, since: u64) -> bool {
        let Some(one) = self.find(id) else {
            return false;
        };
        let before = one.views.len();
        one.views
            .retain(|shown| shown.view != *view || shown.since != since || shown.seen);
        let late = one.views.len() < before;
        if late {
            if one.boxed == Boxed::No {
                one.boxed = Boxed::Wanted;
            }
            self.seq += 1;
        }
        late
    }

    /// The question says this now. What was answered before does not count
    /// for it.
    fn say(&mut self, id: u64, words: Words) {
        self.seq += 1;
        let rev = self.seq;
        if let Some(one) = self.find(id) {
            one.rev = rev;
            one.words = words;
            if one.answer.is_none() {
                let (answer, answered) = oneshot::channel();
                (one.answer, one.answered) = (Some(answer), Some(answered));
            }
        }
    }

    fn progress(&mut self, id: u64, share: f64) {
        self.seq += 1;
        if let Some(one) = self.find(id) {
            one.words.progress = Some(share);
        }
    }

    /// An answer, to what the question said at `rev`. A yes keeps the
    /// question on the screen until its owner says what follows; anything
    /// else closes it. Not taken when the question says something else by now, is
    /// answered already or cannot be answered so.
    fn answer(&mut self, id: u64, rev: u64, pick: Pick) -> bool {
        let Some(one) = self.find(id) else {
            return false;
        };
        let offered = match pick {
            Pick::Yes => one.words.yes.is_some(),
            Pick::Also => one.words.also.is_some(),
            Pick::No => true,
        };
        if one.rev != rev || !offered {
            return false;
        }
        let Some(answer) = one.answer.take() else {
            return false;
        };
        let _ = answer.send((pick, rev));
        if pick != Pick::Yes {
            self.open.retain(|one| one.id != id);
        }
        self.seq += 1;
        true
    }

    fn close(&mut self, id: u64) {
        self.seq += 1;
        self.open.retain(|one| one.id != id);
    }

    /// Takes a question from the views `gone` names.
    fn leave(&mut self, id: u64, gone: impl Fn(&View) -> bool) {
        self.seq += 1;
        if let Some(one) = self.find(id) {
            one.views.retain(|shown| !gone(&shown.view));
        }
    }

    /// Closes what only a tab showed that is not open any more, as if put
    /// off there. Whether there was any.
    fn sweep(&mut self, is_open: impl Fn(&str) -> bool) -> bool {
        let mut put_off = Vec::new();
        for one in &mut self.open {
            let before = one.views.len();
            one.views.retain(|shown| match &shown.view {
                View::Tab(name) => is_open(name),
                View::Window | View::Small => true,
            });
            let last_left = before > 0 && one.views.is_empty();
            if last_left && one.boxed == Boxed::No && one.answer.is_some() {
                put_off.push((one.id, one.rev));
            }
        }
        for (id, rev) in &put_off {
            self.answer(*id, *rev, Pick::No);
        }
        !put_off.is_empty()
    }

    /// What the system's box is to say next, with its revision: nothing
    /// while something is under way, once answered, or while the box says it.
    fn box_words(&mut self, id: u64) -> Option<(u64, Words)> {
        let one = self.find(id)?;
        let to_ask = one.boxed != Boxed::No && one.words.kind != Kind::Busy && one.answer.is_some();
        if !to_ask || one.boxed == Boxed::Open(one.rev) {
            return None;
        }
        one.boxed = Boxed::Open(one.rev);
        Some((one.rev, one.words.clone()))
    }

    /// The system's box closed: the revision it said last.
    fn box_closed(&mut self, id: u64) -> Option<u64> {
        let one = self.find(id)?;
        match one.boxed {
            Boxed::Open(rev) => {
                one.boxed = Boxed::Wanted;
                Some(rev)
            }
            Boxed::No | Boxed::Wanted => None,
        }
    }

    fn told(&self) -> AllTold {
        AllTold {
            seq: self.seq,
            questions: self
                .open
                .iter()
                .filter(|one| !one.views.is_empty())
                .map(|one| Told {
                    id: one.id,
                    rev: one.rev,
                    views: one
                        .views
                        .iter()
                        .map(|shown| shown.view.name().to_owned())
                        .collect(),
                    answered: one.answer.is_none(),
                    words: one.words.clone(),
                })
                .collect(),
        }
    }

    /// The title of the question a view shows: the last one asked there.
    fn title_in(&self, view: &View) -> Option<&str> {
        self.open
            .iter()
            .rev()
            .find(|one| one.views.iter().any(|shown| shown.view == *view))
            .map(|one| one.words.title.as_str())
    }
}

#[derive(Default)]
pub(crate) struct Questions(Mutex<Desk>);

pub(crate) fn setup(app: &AppHandle) {
    app.manage(Questions::default());
}

fn desk(questions: &Questions) -> MutexGuard<'_, Desk> {
    questions.0.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Changes what is open, and tells every view.
fn change<T>(app: &AppHandle, act: impl FnOnce(&mut Desk) -> T) -> T {
    let questions = app.state::<Questions>();
    let done = act(&mut desk(&questions));
    tell(app);
    done
}

/// Tells every view what is open.
pub(crate) fn tell(app: &AppHandle) {
    let app = app.clone();
    let telling = app.clone();
    // Read on the main thread: the last change wins.
    let _ = app.run_on_main_thread(move || {
        let questions = telling.state::<Questions>();
        let (told, small) = {
            let desk = desk(&questions);
            (desk.told(), desk.title_in(&View::Small).map(str::to_owned))
        };
        let _ = telling.emit(CHANGED_EVENT, told);
        question_window::keep(&telling, small.as_deref());
    });
}

/// Asks in `views`; the number names the question from now on, and is the
/// revision of its first words. With nobody
/// waiting for it (`unasked`), the page has longer to show it.
pub(crate) fn ask(app: &AppHandle, words: Words, views: &[View], unasked: bool) -> u64 {
    let id = {
        let questions = app.state::<Questions>();
        let mut desk = desk(&questions);
        let id = desk.ask(words);
        if let Some(one) = desk.find(id) {
            one.unasked = unasked;
        }
        id
    };
    for view in views {
        let patience = if unasked {
            UNASKED_PATIENCE
        } else {
            view.patience()
        };
        show_within(app, id, view.clone(), patience);
    }
    id
}

/// Shows an open question in `view` too, or brings it to the front there:
/// someone asked for it.
pub(crate) fn show_in(app: &AppHandle, id: u64, view: View) {
    if let Some(one) = desk(&app.state::<Questions>()).find(id) {
        one.unasked = false;
    }
    let patience = view.patience();
    show_within(app, id, view, patience);
}

/// Shows an open question to someone whose page cannot: in the system's box.
pub(crate) fn show_boxed(app: &AppHandle, id: u64) {
    let open = {
        let questions = app.state::<Questions>();
        let mut desk = desk(&questions);
        let Some(one) = desk.find(id) else {
            return;
        };
        one.unasked = false;
        if one.boxed == Boxed::No {
            one.boxed = Boxed::Wanted;
        }
        matches!(one.boxed, Boxed::Open(_))
    };
    if open {
        message_box::raise(app, id);
    } else {
        ask_in_box(app, id);
    }
}

fn show_within(app: &AppHandle, id: u64, view: View, patience: Duration) {
    if view == View::Small {
        question_window::raise(app);
    }
    let Some(since) = change(app, |desk| desk.show_in(id, view.clone())) else {
        return;
    };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(patience).await;
        let late = desk(&app.state::<Questions>()).too_late(id, &view, since);
        if late {
            eprintln!("the {} did not show a question in time", place(&view));
            tell(&app);
            ask_in_box(&app, id);
        }
    });
}

fn place(view: &View) -> &'static str {
    match view {
        View::Window => "window",
        View::Small => "small window",
        View::Tab(_) => "browser tab",
    }
}

/// Asks in the system's box what is open under `id`, as long as it is, and
/// again when it says something else by the time the box is answered.
fn ask_in_box(app: &AppHandle, id: u64) {
    let Some(mut next) = desk(&app.state::<Questions>()).box_words(id) else {
        return;
    };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            let unasked = desk(&app.state::<Questions>())
                .find(id)
                .is_some_and(|one| one.unasked);
            let question = next.1.boxed(id);
            let pressed = if unasked && desktop::main_window_on_screen(&app) {
                message_box::ask(&app, question, Manner::Over { take_focus: false }).await
            } else {
                message_box::ask_user(&app, question).await
            };
            let pick = match pressed {
                Some(0) if next.1.yes.is_some() => Pick::Yes,
                Some(1) if next.1.also.is_some() => Pick::Also,
                _ => Pick::No,
            };
            let said = desk(&app.state::<Questions>()).box_closed(id);
            if said.is_some_and(|rev| answer(&app, id, rev, pick, true)) {
                return;
            }
            let again = desk(&app.state::<Questions>()).box_words(id);
            match again {
                Some(words) => next = words,
                None => return,
            }
        }
    });
}

/// The question says this now, wherever it shows. Returns its revision.
pub(crate) fn say(app: &AppHandle, id: u64, words: Words) -> u64 {
    let (rev, box_open) = change(app, |desk| {
        desk.say(id, words);
        desk.find(id).map_or((0, false), |one| {
            (one.rev, matches!(one.boxed, Boxed::Open(_)))
        })
    });
    if box_open {
        // It closes, and one with these words opens.
        message_box::dismiss(app, id);
    } else {
        ask_in_box(app, id);
    }
    rev
}

/// How much of what is under way is done.
pub(crate) fn progress(app: &AppHandle, id: u64, share: f64) {
    change(app, |desk| desk.progress(id, share));
}

/// Waits for the answer: the revision that was said yes to, or none when it
/// was put off or closed.
pub(crate) async fn answer_to(app: &AppHandle, id: u64) -> Option<u64> {
    let (pick, rev) = answered(app, id).await?;
    (pick == Pick::Yes).then_some(rev)
}

/// The same for a question with three answers, which it closes.
pub(crate) async fn pick_of(app: &AppHandle, id: u64) -> Pick {
    let pick = answered(app, id).await.map_or(Pick::No, |(pick, _)| pick);
    close(app, id);
    pick
}

async fn answered(app: &AppHandle, id: u64) -> Option<(Pick, u64)> {
    let answered = desk(&app.state::<Questions>())
        .find(id)
        .and_then(|one| one.answered.take())?;
    answered.await.ok()
}

/// Brings a question that is open back to someone who did again what it is
/// about: a page that stopped working since does not keep it.
pub(crate) fn again(app: &AppHandle, id: u64, view: Option<View>) {
    let boxed = desk(&app.state::<Questions>())
        .find(id)
        .is_some_and(|one| one.boxed != Boxed::No);
    match view {
        Some(view) if !boxed => show_in(app, id, view),
        _ => show_boxed(app, id),
    }
}

/// Takes an answer from a view, or from the system's box (`by_box`).
fn answer(app: &AppHandle, id: u64, rev: u64, pick: Pick, by_box: bool) -> bool {
    let box_open = matches!(
        desk(&app.state::<Questions>())
            .find(id)
            .map(|one| one.boxed),
        Some(Boxed::Open(_))
    );
    let taken = change(app, |desk| {
        let taken = desk.answer(id, rev, pick);
        // Someone answers in a page again: the box is not needed for what
        // follows.
        if let Some(one) = desk.find(id).filter(|_| taken && !by_box) {
            one.boxed = Boxed::No;
        }
        taken
    });
    if taken && box_open {
        message_box::dismiss(app, id);
    }
    taken
}

pub(crate) fn close(app: &AppHandle, id: u64) {
    change(app, |desk| desk.close(id));
}

/// Takes a question out of the app's own windows: another stands for them.
#[cfg(windows)]
pub(crate) fn leave_windows(app: &AppHandle, id: u64) {
    change(app, |desk| {
        desk.leave(id, |view| !matches!(view, View::Tab(_)))
    });
}

/// The views a question shows in; none once it is closed.
pub(crate) fn views(app: &AppHandle, id: u64) -> Vec<View> {
    desk(&app.state::<Questions>())
        .find(id)
        .map(|one| one.views.iter().map(|shown| shown.view.clone()).collect())
        .unwrap_or_default()
}

pub(crate) fn is_open(app: &AppHandle, id: u64) -> bool {
    desk(&app.state::<Questions>()).find(id).is_some()
}

/// Closes what only tabs showed that are gone.
pub(crate) fn sweep(app: &AppHandle) {
    let swept = desk(&app.state::<Questions>())
        .sweep(|name| dirac_host_tauri::browser::tab_is_open(app, name));
    if swept {
        tell(app);
    }
}

/// Where what the tray's menu asks for shows: in the window while it is on
/// the screen, else in the small one.
pub(crate) fn from_the_tray(app: &AppHandle) -> View {
    if desktop::main_window_on_screen(app) {
        View::Window
    } else {
        View::Small
    }
}

/// Which of the views someone asked in can still show them what became of
/// it; another when none can.
pub(crate) fn still_there(app: &AppHandle, asked: &[View]) -> Vec<View> {
    let there: Vec<View> = asked
        .iter()
        .filter(|view| match view {
            View::Window => desktop::main_window_on_screen(app),
            View::Small => true,
            View::Tab(name) => dirac_host_tauri::browser::tab_is_open(app, name),
        })
        .cloned()
        .collect();
    if there.is_empty() {
        vec![from_the_tray(app)]
    } else {
        there
    }
}

/// The small window was closed by its frame: what it shows is put off.
pub(crate) fn small_closed(app: &AppHandle) {
    let shown: Vec<(u64, u64)> = desk(&app.state::<Questions>())
        .open
        .iter()
        .filter(|one| one.views.iter().any(|shown| shown.view == View::Small))
        .map(|one| (one.id, one.rev))
        .collect();
    for (id, rev) in shown {
        if !answer(app, id, rev, Pick::No, false) {
            change(app, |desk| desk.leave(id, |view| *view == View::Small));
        }
    }
}

/// What is open, for a page that starts or missed something.
#[tauri::command]
pub fn questions(app: AppHandle) -> AllTold {
    desk(&app.state::<Questions>()).told()
}

/// The page shows what was open at `seq`.
#[tauri::command]
pub fn question_shown(app: AppHandle, webview: tauri::Webview, seq: u64) {
    if let Some(view) = View::of(Some(webview.label()), None) {
        shown_in(&app, &view, seq);
    }
}

pub(crate) fn shown_in(app: &AppHandle, view: &View, seq: u64) {
    desk(&app.state::<Questions>()).seen(view, seq);
}

/// The answer of a page to a question it shows, which says at `rev` what the
/// person read. Whether it was taken.
#[tauri::command]
pub fn question_answer(app: AppHandle, id: u64, rev: u64, yes: bool, also: Option<bool>) -> bool {
    let pick = Pick::of(yes, also.unwrap_or(false));
    let taken = answer(&app, id, rev, pick, false);
    if !taken {
        // The page may have missed what it says now.
        tell(&app);
    }
    taken
}

#[cfg(test)]
mod tests {
    use super::*;

    fn offer(version: &str) -> Words {
        Words {
            kind: Kind::Plain,
            title: format!("Dirac {version}"),
            text: None,
            notes: Some("Some notes.".to_owned()),
            notes_in_box: None,
            yes: Some("Install".to_owned()),
            also: None,
            no: "Later".to_owned(),
            enter: false,
            progress: None,
        }
    }

    fn tab(name: &str) -> View {
        View::Tab(name.to_owned())
    }

    fn rev(desk: &mut Desk, id: u64) -> u64 {
        desk.find(id).expect("open").rev
    }

    #[test]
    fn one_answer_closes_a_question_in_every_view() {
        let mut desk = Desk::default();
        let id = desk.ask(offer("2.1.0"));
        desk.show_in(id, View::Window);
        desk.show_in(id, tab("one"));
        assert_eq!(desk.told().questions[0].views, ["window", "one"]);
        let mut answered = desk.find(id).unwrap().answered.take().unwrap();
        let shown = rev(&mut desk, id);
        assert!(desk.answer(id, shown, Pick::No));
        assert_eq!(answered.try_recv(), Ok((Pick::No, shown)));
        assert!(desk.told().questions.is_empty());
        assert!(!desk.answer(id, shown, Pick::Yes), "answered twice");
    }

    #[test]
    fn a_yes_is_taken_once_and_the_question_stays_until_what_follows() {
        let mut desk = Desk::default();
        let id = desk.ask(offer("2.1.0"));
        desk.show_in(id, View::Window);
        desk.show_in(id, tab("one"));
        let shown = rev(&mut desk, id);
        assert!(desk.answer(id, shown, Pick::Yes));
        assert!(!desk.answer(id, shown, Pick::Yes), "installed twice");
        assert!(!desk.answer(id, shown, Pick::No), "put off after the yes");
        assert!(desk.told().questions[0].answered);
        // What follows can be answered again.
        desk.say(id, Words::busy("Downloading", "Hide"));
        assert!(!desk.told().questions[0].answered);
        let now = rev(&mut desk, id);
        assert!(!desk.answer(id, now, Pick::Yes), "nothing to say yes to");
        assert!(desk.answer(id, now, Pick::No));
    }

    #[test]
    fn an_answer_counts_for_what_was_shown_only() {
        let mut desk = Desk::default();
        let id = desk.ask(offer("2.1.0"));
        desk.show_in(id, View::Window);
        let older = rev(&mut desk, id);
        desk.say(id, offer("2.2.0"));
        assert!(!desk.answer(id, older, Pick::Yes), "a version never shown");
        assert!(!desk.answer(id, older, Pick::No));
        assert_eq!(desk.told().questions[0].words.title, "Dirac 2.2.0");
        let newer = rev(&mut desk, id);
        assert!(desk.answer(id, newer, Pick::Yes));
    }

    #[test]
    fn a_view_that_does_not_show_a_question_in_time_leaves_it_to_the_box() {
        let mut desk = Desk::default();
        let id = desk.ask(offer("2.1.0"));
        let since = desk.show_in(id, View::Window).unwrap();
        assert_eq!(desk.box_words(id), None, "a box before its time");
        // What a page showed before says nothing about this.
        desk.seen(&View::Window, since - 1);
        desk.seen(&tab("one"), since);
        assert!(desk.too_late(id, &View::Window, since));
        assert!(!desk.too_late(id, &View::Window, since), "two boxes");
        let (said, words) = desk.box_words(id).expect("a box");
        assert_eq!(words.title, "Dirac 2.1.0");
        assert_eq!(desk.box_words(id), None, "two boxes");
        // A page that comes back shows it too, and its answer is the one.
        desk.show_in(id, View::Window);
        assert!(desk.answer(id, said, Pick::Yes));
        assert_eq!(desk.box_closed(id), Some(said));
        assert!(!desk.answer(id, said, Pick::Yes));
        assert_eq!(desk.box_words(id), None);
    }

    #[test]
    fn a_view_that_shows_it_keeps_it() {
        let mut desk = Desk::default();
        let id = desk.ask(offer("2.1.0"));
        let since = desk.show_in(id, tab("one")).unwrap();
        desk.seen(&tab("one"), since);
        assert!(!desk.too_late(id, &tab("one"), since));
        // Asked for there again: the page may have broken since.
        let again = desk.show_in(id, tab("one")).unwrap();
        assert!(desk.too_late(id, &tab("one"), again));
    }

    #[test]
    fn the_box_asks_again_when_it_said_something_else() {
        let mut desk = Desk::default();
        let id = desk.ask(offer("2.1.0"));
        let since = desk.show_in(id, View::Window).unwrap();
        desk.too_late(id, &View::Window, since);
        let (first, _) = desk.box_words(id).unwrap();
        // The box did not take the newer words.
        desk.say(id, offer("2.2.0"));
        assert_eq!(desk.box_closed(id), Some(first));
        assert!(!desk.answer(id, first, Pick::Yes));
        let (second, words) = desk.box_words(id).expect("asked again");
        assert_eq!(words.title, "Dirac 2.2.0");
        assert_eq!(desk.box_closed(id), Some(second));
        assert!(desk.answer(id, second, Pick::Yes));
    }

    #[test]
    fn the_third_button_is_an_answer_only_where_there_is_one() {
        let mut desk = Desk::default();
        let id = desk.ask(offer("2.1.0"));
        assert!(!desk.answer(id, id, Pick::Also));
        let id = desk.ask(Words {
            also: Some("Quit".to_owned()),
            ..offer("2.1.0")
        });
        let words = desk.find(id).unwrap().words.boxed(id);
        assert_eq!(words.buttons, ["Install", "Quit", "Later"]);
        let mut answered = desk.find(id).unwrap().answered.take().unwrap();
        assert!(desk.answer(id, id, Pick::Also));
        assert_eq!(answered.try_recv(), Ok((Pick::Also, id)));
        assert!(desk.find(id).is_none());
    }

    #[test]
    fn nothing_under_way_opens_a_box() {
        let mut desk = Desk::default();
        let id = desk.ask(Words::busy("Looking", "Close"));
        let since = desk.show_in(id, tab("older")).unwrap();
        assert!(desk.too_late(id, &tab("older"), since));
        assert_eq!(desk.box_words(id), None);
        desk.say(id, offer("2.1.0"));
        assert!(desk.box_words(id).is_some());
    }

    #[test]
    fn a_question_in_a_tab_that_is_gone_is_put_off() {
        let mut desk = Desk::default();
        let id = desk.ask(offer("2.1.0"));
        desk.show_in(id, tab("one"));
        desk.show_in(id, tab("two"));
        assert!(!desk.sweep(|name| name == "two"));
        assert_eq!(desk.told().questions[0].views, ["two"]);
        assert!(desk.sweep(|_| false));
        assert!(desk.find(id).is_none());
        // Not one that another view shows as well.
        let id = desk.ask(offer("2.1.0"));
        desk.show_in(id, tab("one"));
        desk.show_in(id, View::Window);
        assert!(!desk.sweep(|_| false));
        assert!(desk.find(id).is_some());
    }

    #[test]
    fn only_a_window_of_the_app_is_one() {
        assert_eq!(View::of(Some("main"), Some("one")), Some(View::Window));
        assert_eq!(
            View::of(Some(question_window::LABEL), None),
            Some(View::Small)
        );
        assert_eq!(View::of(None, Some("one")), Some(tab("one")));
        assert_eq!(View::of(None, Some("window")), None);
        assert_eq!(View::of(None, Some(question_window::LABEL)), None);
        assert_eq!(View::of(None, Some("no name")), None);
        assert_eq!(View::of(None, None), None);
    }

    #[test]
    fn the_box_says_the_short_notes_and_not_the_long_ones() {
        let mut words = offer("2.1.0");
        words.notes_in_box = Some("Release notes: https://example.org".to_owned());
        let boxed = words.boxed(1);
        assert_eq!(boxed.message, "Release notes: https://example.org");
        assert_eq!(boxed.buttons, ["Install", "Later"]);
        let told = Words::tell(Kind::Warning, "Title", "Why.").boxed(1);
        assert_eq!(told.message, "Why.");
        assert!(told.buttons.is_empty());
    }
}
