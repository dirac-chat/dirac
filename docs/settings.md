# Settings

This document describes where Dirac keeps settings, how they reach a user's other devices, and what the homeserver can read of them. Which settings there are and where each is kept is one table, `backend/protocol/src/settings.rs`, generated into `web/src/backend/protocol.gen.ts`. The page's side is `web/src/app/state/preferences`: defaults, checks and what shows (`table.ts`), which account a device goes by (`follow.ts`), what one account has (`ofAccount.ts`), and the page's storage (`layer.ts`). The backend's side is `backend/core/src/account/settings`: the events and how two states become one (`doc.rs`), what is written and when (`keeper.rs`), and the encryption (`seal.rs`).

## Where a setting is kept

| Kept | Settings | Event | The homeserver reads it |
|---|---|---|---|
| On this device | Zoom, time zone, the Enter key, sound, notifications of the system, the volume of the sounds in Dirac's own calls, automatic loading of media, everything of the desktop app and of storage, developer tools, hidden events, the viewer's search for character cards and generation data; and how a view was left: the formatting buttons, the member list and its order, the strip of pictures and the details in the viewer | none | no |
| For the user, open | Theme, Markdown, message layout, joins, leaves and profile changes in chats, names in Recent Mentions, link previews in rooms without encryption, pictures in chats, compression, how the screen of Dirac's own calls is | `chat.dirac.preferences` | yes |
| For one account, open | The notification levels, who is online | `chat.dirac.account_settings` | yes |
| For the user, encrypted | Asking before a link opens, 12 or 24 hours, date format, deleted messages, servers added to Explore Rooms | `chat.dirac.private` | no |
| For one account, encrypted | Typing and read receipts, link previews in encrypted rooms, keywords and how they match | `chat.dirac.private` | no |

What the user prefers follows them to every device. What depends on the machine or the place stays on the device, and so does the state of a view: that is no setting at all.

A setting that tells the homeserver something of the person that it does not know anyway is encrypted. The notification levels are the exception: a device that is not verified has to go by them as well.

With several accounts on a device, the user's own settings are kept in one of them. Nothing is written for a setting nobody changed: a default is the absence of an entry.

## The events

    chat.dirac.preferences       {"v":1, "set":"<name>", "s":{"theme":{"v":"dark","t":1766480000123}}}
    chat.dirac.account_settings  {"v":1, "set":"<name>", "s":{"levels.dm":{"v":"notifyLoud","t":0}}}
    chat.dirac.private           {"v":1, "key":"<public self-signing key>", "nonce":"…", "data":"…"}
      inside                     {"v":1, "youSet":"…", "you":{…}, "accountSet":"…", "account":{…}}

- An entry has the value `v` (null: back to the default) and the time of the change `t` in milliseconds. `t` is 0 for a value that was chosen before settings had times.
- The items of a list are entries of their own, `keyword:<word>` and `exploreServer:<server>`, with the value `true`, or null once removed. So two devices that add something at once keep both. Their order is that of `t`; where nobody knows when an item was added, `t` is its place in the list.
- `set` names the settings a device once gave the account as a whole: nine characters of the time of that write (base 36, milliseconds), then seven random ones. Two different sets are never mixed; the one with the later name stands, whichever arrives last.
- Names, fields and values a version does not know are kept and written back. An event with a higher `v` is neither used nor written, unless the user asks for it.
- A private name in an open event counts for nothing, or the homeserver could set it there.
- Limits: 200 characters for a text, 500 keywords, 100 servers, 64 KiB for an event, 32 KiB of it for names a version does not know, and the newest 200 removed items of each list.

## Two states become one

For each name the entry with the later `t` wins; at the same time the careful value of an encrypted setting, else the greater value in canonical JSON. The result does not depend on the order, and doing it again changes nothing.

A change gets the time of the device's clock, or a millisecond more than the entry it replaces if that is later, so a change to a value one has seen always wins. A time more than a year ahead is void. A clock from before the build counts from the day of the build.

## When something is written

- Two seconds after the last change, one request for an event, and only if the account lacks something this device knows. Nothing is requested to read the settings: they come with the sync.
- What the homeserver says of an event while a write of it is under way is kept, not replaced by the answer to the write: it may be the later one.
- What another device's write replaced, or the homeserver lost, is put back after a random 2 to 20 seconds, at most once in ten minutes, then ever more rarely up to once a day.
- A change is stored on the device first. It survives a restart, "Clear Cache" and a new login, and goes up once the homeserver can be reached. A sign-out waits two seconds at most for it, and for what is still to be put back.
- The device's record is read word by word, so that one a newer version wrote costs only itself; the text as it was is put aside before it is written over (`settings-aside/<slot>`). While it cannot be read now, nothing is written. One that can never be read again is put aside as it is (`settings-damaged/<slot>`), the device starts over from the account's settings, and Settings says so until the user has seen it.

## The encryption

The key is derived with HKDF-SHA-256 from the seed of the account's private self-signing key, with the salt `chat.dirac/app-data/v1` and an info of the event's type, its `v`, the user ID and the public self-signing key, each with its length before it. The seed never leaves the crypto crate (`OlmMachine::app_data_key`). The key exists only on a device that is verified, whose user identity is verified, and that holds the self-signing key the account has now.

The settings are encrypted with XChaCha20-Poly1305 and 24 random bytes as the nonce. The same four values are authenticated with them, so an event cannot be moved to another account, type or identity. The text inside is padded to steps of 4 KiB.

A device that does not know what was chosen keeps to the **careful side** of an encrypted setting: it asks before links, shows nobody typing or read receipts, loads no previews in encrypted rooms. That is so until the account's data is known for the first time, and as long as there is an encrypted event it never could open, or was one. In an account that never had one the ordinary defaults hold. The media pre-fetch asks the homeserver about a link in an encrypted room only while the account's setting is a yes that can be read now, whatever the pages of the device go by. A value only a newer version understands counts as unknown, too. After an identity reset, and when a device writes over an event it never could read, what it does not know is written on its careful side, and Privacy says so once. An event under the current key that does not open is written over by a device that knows the settings.

What the homeserver can still do: show a new device an old state or none, keep two devices from seeing each other's changes, and see that there are encrypted settings, when they change, and their size in steps of 4 KiB.

## Which account a device goes by

The user's own settings on a device are in one of these states. The open and the encrypted part are judged apart.

| State | Meaning |
|---|---|
| `alone` | Nobody is signed in: what shows is this device's |
| `starting` | What the account has is not known yet, or not compared yet |
| `together` | The device goes by the account, and changes go there |
| `undecided` | The device and the account differ, and the user has not chosen. The device keeps what it shows |
| `apart` | The user chose to keep this device's own |

- A new device takes what the account has, before its rooms show. In an account without settings nothing is written until something is changed.
- A device that already had choices gives them to an account that has none, and is `undecided` in one that has others.
- What is one account's own is judged the same way, for each account and for its open and its encrypted part. "Device" is whatever shares one storage of the web client. The desktop window and its browser tabs do (`pageStorage.ts`): they are asked together, and the answer in one holds in all. A second browser of a server is a device of its own: its page keeps what it had (`settingsOf<account>`) until the user has chosen, and the backend, which serves them all, only compares. The backend counts and notifies by one set of rules for all of its pages, the ones it was handed last, also after a page was told to keep its own.
- Going by the account's settings takes no keyword from anybody: those only this device had are added to the account's, and written like a set that is given: at once for the account that is followed, at a random moment within six hours for the others, so that no two homeservers see them come together. A private choice that would show or send more than before is named in the question.
- Nothing is compared before the backend says that what it knows is what the account has now (`settled`): with the first sync of each run, and once an encrypted event can be read. An offer it cannot answer yet (`waits`) is made again when it speaks next, or after half a minute.
- An older version of the web client on the same device, also a tab of it that is still open, keeps its settings in a store of its own. What is changed there is taken over. What hides something there ("Hide typing", previews in encrypted rooms turned off) counts for every account it was set for, also while it is not known yet what the account has: it is a change like any other then, and the later one stands. The opposite is not taken, and is put back there. That store is never told that something is hidden only because nobody knows better, or it would come back as a choice.
- A second account changes nothing. When the account that is followed signs out, the next one is, and it gets the settings with the next change if it has none, but not the added servers, which would tie the two accounts together: they go.
- After the last sign-out the look of the app stays on the device and is offered to nobody, and so does what is the device's own. Encrypted settings, levels and keywords go.
- When the browser loses its storage, or another tab leaves it unreadable, a page goes on with the settings it shows for as long as somebody is signed in. It writes them back only one by one, as the user changes them, and offers none of them to an account. The next start has what is stored and what the account keeps.
