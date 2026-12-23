//! Generates the TypeScript the UI imports, so the contract has one source.

use std::{
    any::TypeId,
    collections::{BTreeMap, HashSet},
    fmt::Write,
};

use ts_rs::{Config, TS, TypeVisitor};

use crate::{
    PROTOCOL_VERSION,
    envelope::ENVELOPE_TS,
    settings::{EXPLORE_SERVER, KEYWORD, SettingKey},
    table::{Scope, Shape, command_table, stream_table},
};

/// Collects the declaration of every type reachable from the tables.
pub struct Collector {
    cfg: Config,
    seen: HashSet<TypeId>,
    decls: BTreeMap<String, String>,
}

impl TypeVisitor for Collector {
    fn visit<T: TS + 'static + ?Sized>(&mut self) {
        if !self.seen.insert(TypeId::of::<T>()) {
            return;
        }
        if T::output_path().is_some() {
            let ident = T::ident(&self.cfg);
            if ident == "JsonValue" {
                return;
            }
            let docs = T::docs().unwrap_or_default();
            self.decls
                .entry(ident)
                .or_insert_with(|| format!("{docs}export {}", T::decl(&self.cfg)));
            T::visit_dependencies(self);
        }
        T::visit_generics(self);
    }
}

impl Collector {
    pub fn cfg(&self) -> &Config {
        &self.cfg
    }
}

fn scope(scope: Scope) -> &'static str {
    match scope {
        Scope::App => "app",
        Scope::Account => "account",
    }
}

/// The whole generated file.
pub fn generate() -> String {
    // Timestamps and counts stay far below 2^53, so they are plain numbers.
    let cfg = Config::new().with_large_int("number");
    let mut collector = Collector {
        cfg,
        seen: HashSet::new(),
        decls: BTreeMap::new(),
    };

    let commands = command_table();
    let streams = stream_table();
    for command in &commands {
        (command.collect)(&mut collector);
    }
    for stream in &streams {
        (stream.collect)(&mut collector);
    }
    let asks = crate::ask::collect(&mut collector);
    collector.visit::<crate::BackendError>();
    // The data of the one-off events.
    collector.visit::<crate::media::UploadProgress>();
    collector.visit::<crate::ListOp<()>>();
    collector.visit::<crate::KeyedOp<()>>();
    // Named by `SETTINGS` below; what is sent has the name as text.
    collector.visit::<SettingKey>();
    collector.visit::<crate::settings::AccountSettings>();
    collector.visit::<crate::settings::SetSettingsParams>();
    collector.visit::<crate::settings::OfferSettingsParams>();
    collector.visit::<crate::settings::SettingsOffered>();
    collector.visit::<crate::settings::ChooseSettingsParams>();

    let cfg = &collector.cfg;
    let mut out = String::new();
    out.push_str(
        "// Generated from backend/protocol by `cargo run -p dirac-protocol --bin gen-ts`.\n\
         // Do not edit: change the Rust definitions and generate again.\n\
         /* eslint-disable */\n\n",
    );
    writeln!(out, "export const PROTOCOL_VERSION = {PROTOCOL_VERSION};\n").unwrap();
    out.push_str(ENVELOPE_TS);
    out.push_str("\n/** Raw JSON, passed through untouched. */\nexport type JsonValue = any;\n");

    for decl in collector.decls.values() {
        out.push('\n');
        out.push_str(decl.trim_end());
        out.push('\n');
    }

    out.push_str(
        "\n/** Every command: its parameters and its result. */\nexport interface Commands {\n",
    );
    for c in &commands {
        writeln!(
            out,
            "  '{}': {{ params: {}; result: {} }};",
            c.name,
            (c.params_ts)(cfg),
            (c.result_ts)(cfg)
        )
        .unwrap();
    }
    out.push_str("}\n\n/** Every question the backend may put to the user: what it sends, and the answer. */\nexport interface Asks {\n");
    for (kind, data, answer) in &asks {
        writeln!(out, "  {kind}: {{ data: {data}; answer: {answer} }};").unwrap();
    }
    out.push_str("}\n\n/** Every stream: its parameters and what it carries. */\nexport interface Streams {\n");
    for s in &streams {
        let item = (s.item_ts)(cfg);
        let (shape, state, op) = match s.shape {
            Shape::Value => ("value", item.clone(), "never".to_owned()),
            Shape::Keyed { .. } => (
                "keyed",
                format!("Array<{item}>"),
                format!("KeyedOp<{item}>"),
            ),
            Shape::List => ("list", format!("Array<{item}>"), format!("ListOp<{item}>")),
        };
        writeln!(
            out,
            "  '{}': {{ params: {}; shape: '{shape}'; item: {item}; snapshot: {state}; op: {op} }};",
            s.name,
            (s.params_ts)(cfg),
        )
        .unwrap();
    }
    out.push_str("}\n\n/** What the transport needs to know about each command at run time. */\nexport const COMMANDS = {\n");
    for c in &commands {
        writeln!(out, "  '{}': {{ scope: '{}' }},", c.name, scope(c.scope)).unwrap();
    }
    out.push_str("} as const;\n\n/** What the replica needs to know about each stream at run time. */\nexport const STREAMS = {\n");
    for s in &streams {
        let shape = match s.shape {
            Shape::Value => "shape: 'value'".to_owned(),
            Shape::Keyed { key } => format!("shape: 'keyed', key: '{key}'"),
            Shape::List => "shape: 'list'".to_owned(),
        };
        writeln!(
            out,
            "  '{}': {{ scope: '{}', {shape} }},",
            s.name,
            scope(s.scope)
        )
        .unwrap();
    }
    out.push_str("} as const;\n\n/** Where each setting is kept in the account, and the careful side of the private ones that have one. */\nexport const SETTINGS = {\n");
    for key in SettingKey::ALL {
        let part = serde_json::to_value(key.part()).expect("a part has a name");
        let careful = key
            .careful()
            .map(|careful| format!(", careful: {careful}"))
            .unwrap_or_default();
        writeln!(
            out,
            "  '{}': {{ part: '{}'{careful} }},",
            key.name(),
            part.as_str().expect("a part's name is text"),
        )
        .unwrap();
    }
    writeln!(
        out,
        "}} as const satisfies Record<SettingKey, {{ part: SettingsPart; careful?: boolean }}>;\n\n/** What the name of a keyword's entry starts with. */\nexport const KEYWORD_PREFIX = '{KEYWORD}';\n/** What the name of an added server's entry starts with. */\nexport const EXPLORE_SERVER_PREFIX = '{EXPLORE_SERVER}';"
    )
    .unwrap();
    // ts-rs leaves a space after a field followed by its doc comment.
    out.lines()
        .map(|line| format!("{}\n", line.trim_end()))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn no_line_ends_in_whitespace() {
        let ts = generate();
        assert!(ts.ends_with('\n'));
        for (number, line) in ts.lines().enumerate() {
            assert_eq!(line, line.trim_end(), "line {}", number + 1);
        }
    }

    #[test]
    fn generates_every_table_entry() {
        let ts = generate();
        for c in command_table() {
            assert!(
                ts.contains(&format!("'{}': {{ params:", c.name)),
                "{} missing",
                c.name
            );
        }
        for s in stream_table() {
            assert!(
                ts.contains(&format!("'{}': {{ params:", s.name)),
                "{} missing",
                s.name
            );
        }
        assert!(ts.contains("export type RoomSummary"));
        assert!(ts.contains("export type TimelineItem"));
        assert!(!ts.contains("bigint"));
    }
}
