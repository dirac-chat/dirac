//! The plugin's commands on iOS, for the system's call screen and the sound.

use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
};

use dirac_host_tauri::{
    ios_call_sound::{self, Output},
    ios_callkit::{self, Asked, Over, Shown},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{ipc::Channel, plugin::Builder, Runtime};

/// The page's call (`web/src/app/utils/shellCall.ts`).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Call {
    id: String,
    account: String,
    room_id: String,
    name: String,
    direct: bool,
    muted: bool,
    camera: bool,
    since: Option<f64>,
}

#[derive(Serialize)]
struct AskedOfCall {
    request: u64,
    call: String,
    what: &'static str,
}

#[derive(Serialize)]
struct Place {
    id: u32,
    kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    current: bool,
}

/// Where the sound goes: iOS lists the other places itself.
#[derive(Serialize)]
struct Outputs {
    outputs: Vec<Place>,
}

impl From<Option<Output>> for Outputs {
    fn from(output: Option<Output>) -> Self {
        let place = |Output { kind, name }| Place {
            id: 0,
            kind,
            name,
            current: true,
        };
        Self {
            outputs: output.map(place).into_iter().collect(),
        }
    }
}

/// The page's listeners, by their event.
#[derive(Default)]
struct Page {
    /// The ID of its call, while it has one.
    call: Option<String>,
    asked: HashMap<u32, Channel<Value>>,
    outputs: HashMap<u32, Channel<Value>>,
}

fn tell(listeners: &HashMap<u32, Channel<Value>>, news: impl Serialize) {
    let news = serde_json::to_value(news).expect("news of a call is JSON");
    for listener in listeners.values() {
        let _ = listener.send(news.clone());
    }
}

static PAGE: Mutex<Option<Page>> = Mutex::new(None);

fn page<T>(act: impl FnOnce(&mut Page) -> T) -> T {
    let mut page = PAGE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    act(page.get_or_insert_with(Page::default))
}

fn ask(page: &Page, call: &str, what: &'static str) {
    static REQUESTS: AtomicU64 = AtomicU64::new(1);
    let asked = AskedOfCall {
        request: REQUESTS.fetch_add(1, Ordering::Relaxed),
        call: call.to_owned(),
        what,
    };
    tell(&page.asked, asked);
}

pub fn set_up() {
    ios_callkit::on_call(|id, asked| {
        let what = match asked {
            Asked::End => "end",
            Asked::Mute(true) => "mute",
            Asked::Mute(false) => "unmute",
            Asked::Hold(true) => "hold",
            Asked::Hold(false) => "resume",
            // Of a ring, not of a call.
            Asked::Answer | Asked::Decline => return,
        };
        page(|page| ask(page, id, what));
    });
    ios_call_sound::on_output(|output| {
        page(|page| tell(&page.outputs, Outputs::from(output)));
    });
}

/// A page that starts to load has no call: the one of the page before is over.
pub fn page_started() {
    let before = page(std::mem::take);
    if let Some(call) = before.call {
        ios_callkit::over(call, Over::Failed);
    }
}

pub fn commands<R: Runtime>(builder: Builder<R>) -> Builder<R> {
    builder.invoke_handler(tauri::generate_handler![
        set_call,
        end_call,
        outputs,
        pick_output,
        resume_call,
        register_listener,
        remove_listener
    ])
}

#[tauri::command]
fn set_call(call: Call) {
    page(|page| {
        if page.call.as_ref() == Some(&call.id) {
            return;
        }
        page.call = Some(call.id.clone());
        // A phone call may have held the page's call before this one. If one holds this too, the
        // system says so once it has the call.
        ask(page, &call.id, "resume");
    });
    ios_callkit::show(
        call.id,
        Shown {
            place: ios_callkit::place(&call.account, &call.room_id),
            name: call.name,
            video: call.camera,
            direct: call.direct,
            muted: call.muted,
            connected: call.since.is_some(),
        },
    );
}

#[tauri::command]
fn end_call(id: String) {
    page(|page| {
        if page.call.as_ref() == Some(&id) {
            page.call = None;
        }
    });
    ios_callkit::over(id, Over::Ended);
}

#[tauri::command]
fn outputs() -> Outputs {
    let on = page(|page| page.call.is_some());
    Outputs::from(on.then(ios_call_sound::output).flatten())
}

/// Opens the system's list of outputs at the page's button.
#[tauri::command]
fn pick_output(x: f64, y: f64, width: f64, height: f64) {
    ios_call_sound::choose(x, y, width, height);
}

/// The user goes on with a call that a phone call holds.
#[tauri::command]
fn resume_call() {
    if let Some(call) = page(|page| page.call.clone()) {
        ios_callkit::go_on(call);
    }
}

#[tauri::command]
fn register_listener(event: String, handler: Channel<Value>) -> Result<(), String> {
    page(|page| {
        let listeners = match event.as_str() {
            "asked" => &mut page.asked,
            "outputs" => &mut page.outputs,
            _ => return Err(format!("the call has no event {event}")),
        };
        listeners.insert(handler.id(), handler);
        Ok(())
    })
}

#[tauri::command]
fn remove_listener(event: String, channel_id: u32) {
    page(|page| match event.as_str() {
        "asked" => drop(page.asked.remove(&channel_id)),
        _ => drop(page.outputs.remove(&channel_id)),
    });
}
