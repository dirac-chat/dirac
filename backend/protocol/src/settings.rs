//! The settings an account keeps for its user: which there are, where each
//! is kept, and what the UI sends and gets.
//!
//! They are kept in three account data events: `chat.dirac.preferences`
//! (how Dirac looks and behaves for the user), `chat.dirac.account_settings`
//! (what belongs to the one account) and, encrypted, `chat.dirac.private`.
//! This table says which setting belongs where. It is the only place that
//! does: a private setting found in an open event counts for nothing. An
//! open one tells the homeserver nothing about the user but taste, or what
//! it sees anyway, or has to hold on a device that is not verified yet (the
//! levels).

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
#[cfg(feature = "ts")]
use ts_rs::TS;

use crate::Json;

/// The four parts an account's settings have. The two of the user are
/// followed from one account; the two of the account are its own.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum SettingsPart {
    /// How Dirac looks and behaves for the user, readable by the homeserver.
    You,
    /// The same, encrypted.
    YouPrivate,
    /// What belongs to this account alone, readable by its homeserver.
    Account,
    /// The same, encrypted.
    AccountPrivate,
}

impl SettingsPart {
    pub const ALL: [SettingsPart; 4] = [
        SettingsPart::You,
        SettingsPart::YouPrivate,
        SettingsPart::Account,
        SettingsPart::AccountPrivate,
    ];

    /// Whether the homeserver must neither read nor write it.
    pub fn is_private(self) -> bool {
        matches!(self, Self::YouPrivate | Self::AccountPrivate)
    }

    /// Whether it is the account's own, not the user's.
    pub fn is_accounts(self) -> bool {
        matches!(self, Self::Account | Self::AccountPrivate)
    }
}

macro_rules! settings {
    ($( $(#[$doc:meta])* $key:ident = $name:literal, $part:ident $(, careful $careful:literal)?; )*) => {
        /// A setting kept in the account. A name never changes its meaning:
        /// what means something else gets a name of its own.
        #[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
        #[cfg_attr(feature = "ts", derive(TS))]
        pub enum SettingKey {
            $( $(#[$doc])* #[serde(rename = $name)] $key, )*
        }

        impl SettingKey {
            pub const ALL: &'static [SettingKey] = &[ $( SettingKey::$key, )* ];

            pub fn name(self) -> &'static str {
                match self { $( Self::$key => $name, )* }
            }

            pub fn part(self) -> SettingsPart {
                match self { $( Self::$key => SettingsPart::$part, )* }
            }

            /// The careful side of a private setting that has one: what it
            /// is taken to be while nobody knows what the user chose.
            pub fn careful(self) -> Option<bool> {
                match self { $( Self::$key => settings!(@careful $($careful)?), )* }
            }

            pub fn from_name(name: &str) -> Option<Self> {
                match name { $( $name => Some(Self::$key), )* _ => None }
            }
        }
    };
    (@careful) => { None };
    (@careful $careful:literal) => { Some($careful) };
}

settings! {
    /// `system`, `light` or `dark`.
    Theme = "theme", You;
    Monochrome = "monochrome", You;
    EnterForNewline = "enterForNewline", You;
    Markdown = "markdown", You;
    /// Whether the composer shows its formatting toolbar.
    FormattingToolbar = "formattingToolbar", You;
    /// Whether the mentions menu includes names.
    MentionNames = "mentionNames", You;
    /// `modern` or `compact`.
    MessageLayout = "messageLayout", You;
    /// Hundreds from `0` to `500`, as text.
    MessageSpacing = "messageSpacing", You;
    PictureNameColors = "pictureNameColors", You;
    ShowMembership = "showMembership", You;
    ShowProfileChanges = "showProfileChanges", You;
    /// Previews of links in rooms without encryption.
    LinkPreviews = "linkPreviews", You;
    /// Several pictures in a row: `separate`, `row` or `wrapped`.
    PictureRows = "pictureRows", You;
    PictureThumbnails = "pictureThumbnails", You;
    PictureShrink = "pictureShrink", You;
    PictureHoverFit = "pictureHoverFit", You;
    ViewerGallery = "viewerGallery", You;
    ViewerInfo = "viewerInfo", You;
    /// Whether pictures are compressed before they are sent.
    Compress = "compress", You;
    /// `smaller`, `balanced` or `higher`.
    CompressQuality = "compress.quality", You;
    /// Whether a very large picture is always asked about.
    CompressAskHuge = "compress.askHuge", You;
    /// One kind of picture: `{ on, askAbove, autoAbove }`, the sizes in
    /// bytes; `autoAbove` is null for never by itself.
    CompressLossy = "compress.lossy", You;
    CompressLossless = "compress.lossless", You;
    CompressTransparent = "compress.transparent", You;
    CompressAnimated = "compress.animated", You;

    /// Whether Dirac asks before it opens a link.
    AskBeforeLinks = "askBeforeLinks", YouPrivate, careful true;
    // How someone writes the time and the date, and their time zone, tell
    // where they are from or where they are.
    Clock24 = "clock24", YouPrivate;
    /// How a date is written, as a pattern.
    DateFormat = "dateFormat", YouPrivate;
    /// An IANA name; empty for the system's.
    TimeZone = "timeZone", YouPrivate;
    // What someone looks at beyond what a chat shows.
    ShowDeleted = "showDeleted", YouPrivate;
    ShowHiddenEvents = "showHiddenEvents", YouPrivate;
    DeveloperTools = "developerTools", YouPrivate;
    /// Whether the viewer looks for character cards and how a picture was
    /// generated by itself.
    ViewerExtraMetadata = "viewerExtraMetadata", YouPrivate;

    /// The levels of ordinary messages, as `MessageLevel`.
    LevelDm = "levels.dm", Account;
    LevelEncryptedDm = "levels.encryptedDm", Account;
    LevelRoom = "levels.room", Account;
    LevelEncryptedRoom = "levels.encryptedRoom", Account;
    /// The levels of messages that name the user, as `SpecialLevel`.
    LevelUserMention = "levels.userMention", Account;
    LevelDisplayName = "levels.displayName", Account;
    LevelUsername = "levels.username", Account;
    LevelRoomMention = "levels.roomMention", Account;
    LevelAtRoom = "levels.atRoom", Account;
    LevelKeyword = "levels.keyword", Account;
    /// Whether the homeserver is asked who is online.
    WhoIsOnline = "whoIsOnline", Account;

    /// Whether others see the user typing, and how far they have read.
    Activity = "activity", AccountPrivate, careful false;
    /// Previews of links in encrypted rooms.
    EncryptedPreviews = "encryptedPreviews", AccountPrivate, careful false;
    /// How a keyword is found, as `KeywordMatch`.
    KeywordMatch = "keywordMatch", AccountPrivate;
}

/// What the name of a keyword's entry starts with; the word follows. A
/// keyword is an entry of its own in `SettingsPart::AccountPrivate`, so that
/// two devices that add different ones keep both. Its value is `true`.
pub const KEYWORD: &str = "keyword:";
/// The same for a server the user added to Explore Rooms, whose name
/// follows, in `SettingsPart::YouPrivate`: the list tells where they look.
pub const EXPLORE_SERVER: &str = "exploreServer:";

/// The lists whose items are entries of their own, with the part of each.
pub const LISTS: [(&str, SettingsPart); 2] = [
    (KEYWORD, SettingsPart::AccountPrivate),
    (EXPLORE_SERVER, SettingsPart::YouPrivate),
];

/// The list an entry is an item of, by what its name starts with, and the
/// item.
pub fn item_of(name: &str) -> Option<(&'static str, &str)> {
    LISTS
        .into_iter()
        .find_map(|(list, _)| Some((list, name.strip_prefix(list)?)))
}

/// The part a name of this version belongs to; `None` for one it does not
/// know.
pub fn part_of(name: &str) -> Option<SettingsPart> {
    let list = LISTS.into_iter().find(|(list, _)| name.starts_with(list));
    match list {
        Some((_, part)) => Some(part),
        None => SettingKey::from_name(name).map(SettingKey::part),
    }
}

/// The `settings` stream: what this account keeps, and what of it is not
/// there and why. Said again whenever something changes.
#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct AccountSettings {
    pub you: SettingsOf,
    pub you_private: SettingsOf,
    pub account: SettingsOf,
    pub account_private: SettingsOf,
    /// The keywords in force, in the order they were added.
    pub keywords: Vec<String>,
    /// The servers the account's user added to Explore Rooms, in the order
    /// they were added.
    pub explore_servers: Vec<String>,
}

impl AccountSettings {
    pub fn part(&self, part: SettingsPart) -> &SettingsOf {
        match part {
            SettingsPart::You => &self.you,
            SettingsPart::YouPrivate => &self.you_private,
            SettingsPart::Account => &self.account,
            SettingsPart::AccountPrivate => &self.account_private,
        }
    }

    pub fn part_mut(&mut self, part: SettingsPart) -> &mut SettingsOf {
        match part {
            SettingsPart::You => &mut self.you,
            SettingsPart::YouPrivate => &mut self.you_private,
            SettingsPart::Account => &mut self.account,
            SettingsPart::AccountPrivate => &mut self.account_private,
        }
    }
}

/// One part of the settings an account keeps.
#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SettingsOf {
    /// The values by name, without the items of lists
    /// (`AccountSettings::keywords`, `explore_servers`) and without names
    /// this version does not know. A name that is missing has its default, or
    /// its careful side while `careful` is set. For the account's own parts
    /// the values in force on this device; for the user's parts the
    /// account's.
    pub values: BTreeMap<String, Json>,
    pub kept: SettingsKept,
    /// What this device goes by, for the account's own parts. Whom the
    /// user's parts follow is the UI's to decide; they are `together` here,
    /// but for `undecided` when another device gave the account its settings
    /// in the same moment as this one, and they differ.
    pub state: SettingsState,
    /// The names in which this device differs from the account, while
    /// `state` is `undecided` or `apart`. An item of a list counts with what
    /// its name starts with.
    pub differs: Vec<String>,
    /// A private setting whose value is not in `values` is on its careful
    /// side: this device does not know yet what the user chose, or cannot
    /// read it.
    pub careful: bool,
    /// Why this part cannot be read or written now.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub locked: Option<SettingsLock>,
    /// Something changed here that the homeserver does not have yet.
    pub waiting: bool,
    /// Why what is waiting was not taken.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub problem: Option<SettingsProblem>,
    /// Something to tell the user once (`settings.choose` with `noted` ends
    /// it).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub note: Option<SettingsNote>,
}

/// Whether the account has something of a part.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum SettingsKept {
    /// Not known: this run's first sync is not in and nothing was known
    /// before, or it cannot be read.
    #[default]
    Unknown,
    /// Nothing: every value is the default.
    Nothing,
    Something,
}

/// What this device goes by.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum SettingsState {
    /// The device's own values, until the account's are known.
    Starting,
    /// The account's values, as on its other devices.
    #[default]
    Together,
    /// Set up differently from the account: the device's own values, until
    /// the user chose.
    Undecided,
    /// The device's own values, as the user chose.
    Apart,
}

/// Why a private part, or an event of a newer Dirac, cannot be used here.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum SettingsLock {
    /// This device is not verified.
    Unverified,
    /// Verified, but the account's keys have not come here yet.
    WaitingForKeys,
    /// The account has no encryption identity.
    NoIdentity,
    /// Encrypted for an identity the account had before, or that this
    /// device does not know yet.
    OtherIdentity,
    Damaged,
    /// Written by a newer Dirac, in a form this one cannot read.
    NewerDirac,
    /// Larger than this version takes.
    TooLarge,
}

/// Why the homeserver does not have a change.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum SettingsProblem {
    /// The homeserver refused it. Tried again with the next change, and at
    /// the next start.
    Refused,
    /// More than fits: too many keywords.
    TooLarge,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum SettingsNote {
    /// Encrypted settings no device could read any more were written over,
    /// here or on another device, after a reset of the encryption identity
    /// or because the user said so: what the user had chosen there is not
    /// known, and is on its careful side now.
    CarefulAfterReset,
    /// No earlier choices were found, although there should be some: this
    /// device just signed in and the account has other devices, or the
    /// account had encrypted settings before this device could read them,
    /// and has none now.
    NothingFound,
    /// What this device had stored of the settings, open and encrypted, can
    /// never be read again: it started over from what the account has.
    StartedOver,
}

/// A change by the user.
#[derive(Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SettingChange {
    /// A `SettingKey`, or an item of a list: `keyword:` and the word,
    /// `exploreServer:` and the server.
    pub key: String,
    /// Null for the default, and for an item that is removed.
    pub value: Json,
    /// How long ago it was made, in milliseconds: a time would mix two
    /// clocks where the UI and the backend run on different machines.
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<u64>"))]
    pub age: u64,
}

#[derive(Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SetSettingsParams {
    pub changes: Vec<SettingChange>,
}

/// A value this device has and offers to the account.
#[derive(Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct OfferedSetting {
    pub key: String,
    pub value: Json,
    /// It differs from the default, or the user is known to have chosen it.
    pub chosen: bool,
    /// How long ago it was changed, in milliseconds, when that is known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub age: Option<u64>,
}

/// `settings.offer`: everything this device has of one part.
#[derive(Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct OfferSettingsParams {
    pub part: SettingsPart,
    pub values: Vec<OfferedSetting>,
    /// Written at a random moment within some hours, not at once: several
    /// accounts that write the same in the same second show that they are
    /// one person's.
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<bool>"))]
    pub later: bool,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SettingsOffered {
    pub outcome: OfferOutcome,
    /// The names that differ, when they do.
    pub differs: Vec<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum OfferOutcome {
    /// The account had nothing and has these now.
    Given,
    /// The account has the same, or this device had chosen nothing: it goes
    /// by the account's.
    Joined,
    Differs,
    /// It cannot be said yet what the account has. An offer of the
    /// account's own part is kept and settled by itself; one of the user's
    /// part is made again when `kept` changes.
    Waits,
}

/// `settings.choose`.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct ChooseSettingsParams {
    pub part: SettingsPart,
    pub choice: SettingsChoice,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum SettingsChoice {
    /// The account's own part: go by what the account has, or give it this
    /// device's where it has nothing. The user's part: ends `undecided`.
    Together,
    /// The account's own part: this device keeps its own. The user's part:
    /// ends `undecided`.
    Apart,
    /// Write over an event this version cannot read (`newerDirac`,
    /// `damaged`, `tooLarge`).
    Overwrite,
    /// The user saw the note.
    Noted,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_those_the_accounts_have() {
        let mut seen = std::collections::BTreeSet::new();
        for key in SettingKey::ALL {
            assert!(seen.insert(key.name()), "{} twice", key.name());
            assert_eq!(item_of(key.name()), None);
            assert_eq!(SettingKey::from_name(key.name()), Some(*key));
            assert_eq!(
                serde_json::to_value(key).unwrap(),
                serde_json::Value::from(key.name())
            );
            assert_eq!(part_of(key.name()), Some(key.part()));
            // Only what the homeserver must not decide has a careful side.
            assert!(key.careful().is_none() || key.part().is_private());
        }
        assert_eq!(part_of("keyword:tea"), Some(SettingsPart::AccountPrivate));
        assert_eq!(item_of("keyword:tea"), Some((KEYWORD, "tea")));
        assert_eq!(
            part_of("exploreServer:example.org"),
            Some(SettingsPart::YouPrivate)
        );
        assert_eq!(part_of("somethingNewer"), None);
    }
}
