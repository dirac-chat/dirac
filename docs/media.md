# Media: images, emoji, stickers and avatars

This document describes how Dirac loads, caches, displays and uploads images. It covers custom emoji and stickers, avatars, image attachments on upload, and emoji suggestions. The numbers are the values the app uses today.

"Pack media" means custom emoji, stickers and pack avatars, and the same images where they appear as reactions, inline message emoji and unencrypted timeline stickers. The "canonical MXC" is the `mxc://` URI stored in the pack. A "poster" is a small still frame kept for an animated image.

## Where media comes from

The page loads media by URL from the homeserver's authenticated media endpoints. In a browser, a service worker adds the account's access token to those requests, so the page never holds the token; a file of a message that is not sent yet is answered from the account's worker, which holds it in the send queue (`web/src/sw-local.ts`). In the desktop and Android apps, the backend serves media itself from its `dirac-media` scheme, avatars included: from its media cache or the homeserver, with ranges for audio and video, and with encrypted attachments decrypted natively. On Linux, and on macOS for now, the system's media player cannot load from a scheme of its own, so audio and video are fetched from the scheme and handed to the player as a blob. `backend/README.md` ("Media" and "Saving files") describes the backend's side, including downloads.

## What loads by itself

- `mediaAutoLoad` has four values. `state/pictureLoading.ts` says what each lets load: what messages carry (`messageMediaLoads`), and what the app itself is made of (`appPicturesLoad`: the pictures of people, rooms, spaces and roles, banners, custom emoji).
- With "nothing" ("Never, even for profiles" in Settings) no request for a picture leaves without a press. `state/hooks/picturesHeld.tsx` is the one place that decides it. Everything that loads pictures asks there, so a view that shows one through `UserAvatar`, `RoomAvatar`, `PackMedia`, `CustomEmoji` or `BannerPicture` needs nothing of its own.
- A place that the user opens to see, choose or change pictures stands in `PicturesAsked`: the emoji board, the rows of the settings with a picture, a pack. A pressed emoji or sticker shows everywhere until the app is closed (`askForPicture`).
- A picture the device already has is held back as well. One just picked on the device is shown.
- `web/tests/support/pictureGuards.mjs` refuses a picture loaded or drawn anywhere else. It lists each place that does so, with the reason.
- "nothing" is stored as `mediaAutoLoad: 'never'` with `mediaAutoLoadProfiles: false` beside it, because earlier versions read a value they do not know as "always".
- Outside of the page: the Android app's notifier keeps the switch `pictures` and fetches none without it, and `CallBridge` refuses Element Call's downloads.

## Pack media display

### Required behavior

- Once an emoji has loaded, scrolling it out and back never shows its `:shortcode:` placeholder while its resource is in the bounded working set.
- Static emoji stay visually stable. An animated emoji may show its still poster while playback resumes, never text or a blank tile.
- First-time content may show the placeholder. Content near the viewport starts loading before it is visible.
- Cached content and usable previews appear without waiting for a preferred representation or an animation upgrade.
- A visible image whose load failed for a transient reason recovers on its own, without a click, hover, reopen or scroll.
- Authentication, auto-load settings, reduced motion, download limits, invalid-image fallback and logout cleanup always apply.
- Display never waits on persistence. Validated bytes are shown at once and disk writes are best-effort background work.
- A failed upgrade never removes a good preview. A ready original is not swapped back to a preview when policy is re-evaluated.
- Every image is validated by a native decode before it is cached or shown. A response that cannot be decoded is evicted and the next source is tried.

### Source selection

The requested size is the CSS size times the device pixel ratio (clamped to 1 to 2), rounded up to a bucket of 64, 128, 320 or 512 px.

Whether an image animates is read from `info.is_animated`, then the legacy vendor-prefixed flag (`MATRIX_IMAGE_ANIMATED_PROPERTY_NAME`), then the MIME type (`image/gif` and `image/apng` animate, `image/jpeg` does not). Anything else is unknown. Reactions and inline emoji usually carry no metadata, so they are unknown.

Sources are tried in this order:

1. The original, when metadata says it is at most 2 MiB, not oversized in resolution, no larger than the requested size, and either animation is allowed or the image is known to be still.
2. A pack-authored thumbnail, when it is a different MXC and at least the requested size.
3. The original, when it is small, known to be animated, animation is allowed, and nothing above applied.
4. The original as a bounded probe, when animation is unknown and allowed, the size is unknown or at most 2 MiB, and nothing above applied.
5. The server thumbnail (`scale`, bucket size, `animated` set to whether animation is allowed).
6. The original as the last fallback, unless animation is not allowed and the image is known to be animated.

Rules for the bounded probe:

- A server may accept `animated=true` on the thumbnail endpoint and still return a still image. A thumbnail alone therefore never settles whether an image animates, so the original goes first.
- The probe is capped at 2 MiB of received bytes, including chunked responses without `Content-Length`, even if metadata claims a smaller size.
- If the probe has not answered after 1 s, the server thumbnail is fetched in parallel and shown as a preview. The probe continues and upgrades the preview if the image animates.
- A still original that arrives behind a still preview already at display size is not swapped in. An undersized preview is replaced.
- An original larger than 2 MiB is not fetched automatically once a preview exists.

A load the user asked for (pressing the placeholder, or a hover or focus preview) has no byte limit. Automatic probes and user-initiated loads are tracked separately, with separate failure records. A probe that hits its limit never fails or cancels a user-initiated load of the same image.

### Timeouts, retry and failure caching

| Item | Value |
| --- | --- |
| Thumbnail transfer, headers and body | 5 s |
| Original transfer, headers and body | 30 s |
| Disk lookup head start before the network | 100 ms |
| Parallel preview after an unanswered probe | 1 s |
| Storage open or transaction | 2 s, then storage is bypassed for 30 s |
| Native decode validation | 10 s |
| Poster preparation | 10 s |
| Automatic retry schedule | 1 s, 3 s, 10 s, then every 30 s, each plus up to 250 ms |
| Retry after an unexpected loader error | 3 s |

| Failure | Remembered for |
| --- | --- |
| Over the automatic byte or resolution budget | 300 s |
| HTTP 404, or bytes that cannot be decoded | 300 s |
| HTTP 401 or 403 | Until an explicit retry or a session change |
| Anything else | At least 1 s, or the `Retry-After` value if longer |

- There is one retry schedule per shared resource, not per consumer. Retries run only while the image is visible, the app is online and in the foreground.
- `Retry-After` is honored as seconds or as a date. Going online or returning to the foreground retries at once.
- A transfer aborted because its last consumer went away is not a failure and gets no backoff.
- Missing, corrupt and unauthorized sources are not polled. The failure cache holds at most 512 entries.
- A success clears an error left by an earlier failed attempt.

### Caching budgets

| Tier | Total | Per entry |
| --- | --- | --- |
| Pack memory pool | 32 MiB | 2 MiB |
| Pack disk store (IndexedDB `dirac-pack-media`) | 64 MiB | 2 MiB |
| Disk entries no loaded pack references | Shares the 64 MiB | 512 KiB |
| Retained display resources | 16 MiB estimated, 1,024 entries | |
| Queued disk writes | 16 MiB | |

| Item | Value |
| --- | --- |
| Speculative loads (near the viewport, not visible) | 16 at once |
| Disk write batch | Up to 32 images or 50 ms |
| Last-used update on read | At most once per hour per entry |
| Age-out of unreferenced entries | 7 days without use |

- Visible demand is never capped. Background tabs suspend speculative work and automatic retries.
- Every displayed pack image persists by default. Media that no loaded pack references is flagged unreferenced, limited to 512 KiB, and evicted before any referenced pack media. An unreferenced write never downgrades an entry already stored as referenced.
- Disk entries are keyed by MXC for originals and by MXC, size and animation mode for server thumbnails. An original and a derivative never share a key. Memory keys also carry the session scope.
- Disk hits are coalesced per representation, validated once and promoted into the memory pool.
- Byte totals and recency are kept apart from the image records and updated in the same transaction, so ordinary writes never scan the whole store and totals stay consistent across tabs.
- The disk store records the MXC, byte size and last-used time only. It records no room, sender or message content, including for media seen in encrypted rooms.
- Object URLs are owned centrally, reference-counted, and revoked only after every consumer has committed its replacement. A URL in use by a live image is never revoked.
- Logout clears the memory pools and the disk store, and aborts transfers in flight.

### Visibility, animation and reduced motion

- Two observers run on the nearest scrolling ancestor: "near" (600 px vertical margin) starts preparation, "visible" (no margin) allows playback.
- An animated original keeps a still poster under the playback layer. When the image leaves the visible region the animation is dropped and the poster stays.
- Under reduced motion a real still representation is shown; a GIF or animated WebP is never just paused with CSS. An original known to be animated is not fetched just to extract a still frame; the server's static thumbnail is used.
- Hovering or focusing an image previews its animation, and the preview stops when hover or focus ends. Under reduced motion the context menu toggles a preview.
- An animation larger than 2048 px on either edge, or larger than 4,000,000 pixels, shows its poster until deliberately previewed. This is checked on dimensions, not bytes, from metadata before download, from the bytes after download, and for cached playback.
- Animated AVIF is recognized by the `avis` brand in its `ftyp` box and played natively. It is never flattened to a still by the shared renderer. Reduced motion and visibility rules still apply.
- A non-interactive image (`interactive={false}`) renders no load button and does not consume right-click or long-press. The owning control, such as a reaction button, receives the event.
- Large stills shown first are reduced to display size later, one at a time, when the browser is idle.
- Two memory quantities are tracked: retained encoded bytes plus posters (budgeted), and an estimate of decoded frames for animations currently playing (diagnostic only).

### Hidden and spoilered media

- Automatic loading follows the `mediaAutoLoad` setting (`always`, `unmetered`, `never`) and a per-room switch. `unmetered` uses the metered-network signal on Android; elsewhere the network counts as unmetered.
- When automatic loading is off, a sticker in a message is served from cache only until it is pressed. Custom emoji, reactions and the pictures of packs are a part of the text or of the app and load whatever the setting says.
- A cache-only consumer never causes a network request, and its miss never suppresses the load of another consumer that is allowed to use the network.
- Attachments, stickers and link previews can be blurred for three reasons, resolved in this order: `spoiler` (set by the sender), `filtered` (the viewer filters media from that sender), `hidden` (the viewer hid that item).
- Spoiler and filter are rules. Revealing an item records a separate reveal and "Re-hide" removes it; the rule itself is unchanged. A manual hide is a plain toggle and is not offered while a rule covers the item.
- Avatars and profile banners are identity, not attachments. They load and stay visible when automatic loading is off.

### Identity

- The choice of display URL or thumbnail never changes the canonical MXC used in emoji HTML, reaction keys, sticker content or recent-emoji identity.
- Sending a sticker uses the pack record's canonical MXC and its existing `info` (`{}` if absent). It makes no media request and does no download or encoding.
- Pack media is not routed through attachment encryption because a room is encrypted.

## Pack upload optimization

Images added to a pack are optimized automatically before upload, with no dialog. The setting "Optimize emojis & stickers" is on by default, is independent of attachment compression, and is captured when the file is selected. When it is off the original bytes are uploaded, but dimensions, MIME type and animation are still read from the bytes.

| Usage | Canonical long edge | Preview long edge |
| --- | --- | --- |
| Emoji only | 256 px | 128 px |
| Sticker only | 512 px | 320 px |
| Both, or unspecified | 512 px | 128 px |
| Pack avatar | 256 px | 256 px |

Usage comes from the image's own setting, then the pack setting, else both.

Acceptance rule: the optimized file replaces the original only if it is smaller and either saves at least 10% and at least 4 KiB, or has at most a quarter of the source pixels. Otherwise the original is kept and reported as "Already efficient". A preview is kept only when the image is larger than the preview target and the preview is at least 1 KiB smaller than the canonical file.

What is preserved:

- Never upscale, crop or change aspect ratio. No palette reduction.
- Alpha, animation, frame timing and loop count. Animated images become animated WebP with no frame-rate cap. If timing or loop count cannot be kept exactly, the original is retained.
- GIF frame delays that are missing or at most 10 ms play at 100 ms in browsers. Optimization keeps that effective timing.
- JPEG stays JPEG. Every other still format goes through the lossless PNG path, so opaque artwork is never sent through JPEG.
- The format is read from the bytes, not the extension or MIME type. Only JPEG, PNG, GIF and WebP are optimized; other formats and vector images are uploaded unchanged ("Original retained").
- PNG payload text chunks (see "Categories" below) are copied onto the optimized result. An animated PNG carrying one is uploaded unchanged.
- Reported dimensions reflect the displayed orientation: JPEG EXIF orientations 5 to 8 swap width and height, even when the original bytes are kept.
- Replacing an image keeps unknown fields inside `info`. Only fields derived from the bytes are replaced.

Limits: inputs over 64 MiB, over 24,000,000 pixels, or over 64,000,000 pixels summed across frames are uploaded unchanged. One preparation job runs at a time, with a 30 s limit for animations. Canceling releases the worker.

Status text runs "Preparing", then "Uploading" with a percentage, then one of "Optimized" with both sizes, "Already efficient" or "Original retained" with a reason. "Optimize existing pack" and the per-image "Optimize" action run even when the automatic setting is off. Optimization never publishes: "Apply Changes" is the only publish step. Replacing an image changes its MXC for future uses only; history is not rewritten and old media is not deleted.

## Pack editing and deletion

### Editing

- Editing requires permission to send `im.ponies.room_emotes` state in that room. Who uploaded the images is irrelevant. Permission is checked again before publishing.
- Saving fetches the current state and does a three-way merge, so unrelated changes made since editing began survive. A field changed on both sides is rejected with a message to reopen the pack.
- Serialized pack content over 60 KiB is rejected before sending, to leave room for the event envelope.
- Matrix has no atomic compare-and-swap for state. A last-writer race between two editors remains possible.

### Deletion

| Context | Action | Effect |
| --- | --- | --- |
| Room or space pack, with permission | "Delete pack" | Removes the pack for everyone, including through favorites and space inheritance |
| Personal pack (`im.ponies.user_emotes`) | "Reset personal pack" | Clears images, name, avatar and attribution; the slot remains |
| Favorite (`im.ponies.emote_rooms`) | "Remove from favorites" | Affects the current account only |

- Deleting writes exactly `{}` as the content at the same room and state key. Content with neither `pack` nor `images` is treated as deleted. This convention is local; the Matrix image pack proposal does not define deletion. Empty-string state keys are valid.
- Delete and reset never go through the save and merge path. Merging `{}` would produce `{pack:{}, images:{}}`, which reads as a live pack.
- A save from an editor whose base was live but whose current content is deleted is rejected, including drafts that only add images. A stale editor cannot resurrect a pack.
- Delete re-checks permission, re-fetches the current state and compares it with the content the user reviewed. An already deleted pack counts as success. Changed content requires a fresh review.
- Account-data reads for reset and favorites go to the server, not to the sync cache.
- New pack names treat deleted state keys as taken. Reusing one would reconnect other users' stale favorites.
- A favorite whose pack was deleted shows as "Pack deleted" with a remove action. Other users' favorites are never rewritten.
- Bulk delete is sequential. Completed packs leave the selection; failed and unattempted ones stay for retry.
- The confirmation names the pack, its image count and the room, and states that sent messages, recent emoji shortcuts and uploaded files remain. Delete and reset are unavailable while saving, uploading or optimizing, or with pending drafts.
- While a request is pending every button in the confirmation is disabled, so the dialog itself must be focusable and the dismiss handlers must read live state.
- Deletion is not permanent or atomic: media is never purged, recent-emoji entries survive, and caches are not evicted synchronously.

## Avatars

| Pool or store | Total | Per entry |
| --- | --- | --- |
| Avatar memory pool | 16 MiB | 2 MiB |
| Thumbnail memory pool | 48 MiB | 8 MiB |
| Full-image memory pool | 96 MiB | 24 MiB |
| Avatar disk store (IndexedDB `dirac-avatar-media`) | 32 MiB | 2 MiB |

| Item | Value |
| --- | --- |
| Size buckets | 64, 128, 256, 512 px, from CSS size times device pixel ratio (capped at 2) |
| Thumbnail request | `crop`, bucket size, `animated` set unless reduced motion |
| Transfer timeout | 30 s |
| Transfer limit | 2 MiB for previews, 64 MiB for originals |
| Decode limits | 4,000,000 pixels for previews, 24,000,000 for originals, 64,000,000 summed across frames |
| Failure cache | 30 s per representation, 512 entries |
| Notification icon | 128 px, static |
| Profile data freshness | 5 minutes fresh, kept 10 minutes, one retry |

- Only validated previews are stored on disk. Originals stay in memory, in the full-image pool, and are requested only when the avatar viewer opens.
- Disk eviction is least recently used; the last-used time is updated at most once per hour. There is no sweep by room membership.
- Avatars are fetched by the loader itself, with the account's media access as described in "Where media comes from". Requests go only to media endpoints on the user's own homeserver.
- A server that does not allow cross-origin fetches falls back to a plain image element. Authenticated media never uses that path.
- Disk keys include homeserver, user, MXC, size, crop method and animation mode. Keys never contain tokens and never cross accounts. Bytes are keyed by content, not by user or room.
- An animated request falls back to the static thumbnail. There is no automatic fallback to the original. HTTP 401 and 403 stop at once.
- Formats whose dimensions cannot be read from the bytes are measured by native decode under a 10 s limit, then rasterized to a bounded PNG preview. The viewer keeps the source bytes.
- A failed avatar shows the static fallback (initials or icon). It retries after about 30 s, on reconnect, and when the service worker changes.
- The disk epoch and the data are read and written in one transaction, so a download that began before a clear cannot repopulate the store from another tab.
- Logout invalidates every consumer and clears the store. Clearing the cache broadcasts a separate, non-terminal message after the disk clear commits; other tabs reload previews and stay signed in.
- Notifications use an already cached preview at once and never wait for one. A missing preview is warmed for next time. The icon URL lives until the notification closes.
- One subscription per client applies name and avatar changes to cached profiles even when no profile view is open. Room-member avatars are resolved separately from global profiles.

Avatar upload: the setting "Optimize profile pictures" is independent, on by default, and captured at file selection. The target is a 512 px long edge with no upscale and no forced crop. The acceptance and preservation rules are those of pack uploads. No thumbnail file is uploaded. A failed profile save can be retried without uploading again. An uploaded avatar is placed in the caches, so it displays without a download.

## Image compression on upload

Two independent features run on outgoing images before encryption and upload. Location stripping is always on. Compression of the original is optional. Thumbnail, blurhash and dimensions derive from the bytes that are sent. Files that trigger nothing upload at once. Forwarded media and non-image files are untouched.

### Categories

The first match wins.

| Category | Matches | Output |
| --- | --- | --- |
| Animated | GIF, APNG, animated WebP | Animated WebP, full frame rate, long edge capped at 1600 px |
| Transparent | Still image with real alpha | Lossless PNG, downscaled to a 2560 px long edge |
| Lossy | JPEG, lossy WebP, AVIF, HEIC | JPEG, downscaled to 4096 px if larger |
| Lossless | Opaque PNG, BMP, TIFF, lossless WebP | JPEG, downscaled to 4096 px if larger |

- An image with an alpha channel that is fully opaque is treated as opaque.
- A PNG carrying a payload text chunk goes through the PNG path and the chunks are copied onto the result unchanged. The WebP option is hidden for it. The ten payload keywords are the set `PNG_PAYLOAD_KEYWORDS` in `web/src/app/utils/media/compression/pngChunks.ts`. Other text chunks are not a trigger.
- An animated PNG carrying a payload is never offered compression. It is still location-stripped.
- Palette reduction (256 colors) and WebP for transparent images are explicit choices in the dialog, never silent.

### Compression defaults

| Category | Ask above | Suggested auto limit |
| --- | --- | --- |
| Lossy | 4 MiB | 8 MiB |
| Lossless | 3.5 MiB | 8 MiB |
| Transparent | 6 MiB | 8 MiB |
| Animated | 2 MiB | 6 MiB |

| Preset | Lossy JPEG | Lossless to JPEG | Animated WebP |
| --- | --- | --- | --- |
| Smaller | 72 | 84 | 70 |
| Balanced (default) | 80 | 90 | 78 |
| Higher | 88 | 94 | 85 |

- Compression is on by default, every category is enabled, and no category compresses automatically until the user sets an auto limit.
- Below "ask" the file is sent as is. From "ask" up to the auto limit the dialog appears. At or above the auto limit compression is silent, and still subject to the gain gate.
- Resolution flag: a longest side over 8000 px or more than 24,000,000 pixels forces the dialog regardless of bytes. One global toggle.
- Gain gate: the compressed result is used only if it is at least 20% smaller and saves at least 512 KiB. Otherwise the original is sent.
- The dialog's suggested auto limit is the smaller of the table value and 95% of the current file size. Turning auto on in settings starts at twice the default "ask" value.

### Dialog and undo

- The dialog opens as soon as the rule trips and shows progress while the trial runs. Choosing to compress before the trial ends waits for it. If the gain gate fails, the original is sent and the dialog says so.
- The upload is held until the dialog resolves. Dialogs are sequential, one per image, with a counter.
- Choices: stop asking for this category; not now; compress this time; always compress this category above a size. Dismissing the dialog counts as "not now".
- Queued items are re-evaluated against current settings before each dialog, so a category-wide choice applies to the rest of the batch.
- Every compressed image keeps its original until the message is sent. The upload card switches between the two; switching cancels the upload in progress and uploads the other variant.
- A file over the server's upload limit offers "Compress to send". Submitting is blocked while any item is held or oversize, so an unencrypted staging file is never sent into an encrypted room.

### Metadata policy

- The GPS directory, the embedded EXIF thumbnail and location XMP properties are removed from JPEG, PNG and WebP without re-encoding pixels. In HEIC, AVIF and TIFF the GPS directory and the location XMP properties are removed in place.
- Every picture somebody picks passes `withoutPlace` (`web/src/app/utils/media/withoutPlace.ts`) before it is uploaded: in a message or as a file, shared to the app, as a profile, room, space or pack picture, in an emoji and sticker pack, as the icon of a power level. A new way to upload pictures goes through it too.
- It runs for every image, including when compression is disabled, declined or not triggered. There is no off switch. A picture is recognized by its bytes, not by its name or type.
- Camera, lens and exposure EXIF are kept. PNG text chunks are kept, except compressed or hex-encoded EXIF and XMP, and coordinates.
- Orientation is baked into pixels only when compressing. When only stripping, the orientation tag is kept.
- The places an IPTC or Photoshop block names (city, state, country) go from JPEG and TIFF, and location XMP properties from GIF.
- A JPEG keeps its length, so that what stands after its main picture is still found by its offset. The pictures there (a gain map) and the film of a motion photo, also in HEIC, are cleaned the same way.
- Videos: MP4, MOV, 3GP, WebM and Matroska (`filmPlace.ts`). The location in their metadata and the tracks in which cameras and drones record their position (GoPro, DJI, Sony, Android, timed locations of iPhones, subtitles with GPS lines) become free space; pictures, sound and every offset stay. Only the index of a video is read, never the whole file. A video whose index is damaged or larger than 64 MiB is sent as it is.
- A video shared to the Android app is changed in the app's own copy (`amend_share`).
- SVG and unrecognized formats are not stripped.

## HEIC and HEIF

- A HEIC or HEIF file is always converted to JPEG on send. This is a compatibility fix, not compression: it ignores the compression toggle, thresholds and the gain gate, and shows no dialog.
- Detection is by the `ftyp` brand in the bytes (`heic`, `heix`, `heif`, `mif1`, `heim`, `heis`, `hevc`, `hevx`, `msf1`), never by MIME type. A file whose major brand is AVIF is not HEIC.
- The conversion uses the quality preset's lossy value and the 4096 px downscale. Only the primary image is used.
- Until the message is sent, the upload card can switch between the converted JPEG and sending the original as a file. The original is still location-stripped.
- A file that cannot be decoded is never a hard error. It falls back to the stripped original sent as a file. Each HEIC in a batch converts independently in the background.
- On receive, an image labeled `image/heic` or `image/heif`, or with a missing or generic MIME type and HEIC bytes, is transcoded to JPEG for display. A raw HEIC is never handed to the webview.
- Decoding runs in a worker with a WebAssembly decoder that is loaded only when the first HEIC appears.

## Animated upload thumbnails

Applies to uploaded attachments only. Animation is detected from the bytes. Inputs are GIF, APNG and animated WebP. The output is always animated `image/webp`.

| Item | Value |
| --- | --- |
| Trigger | Original over 1 MiB, or over 2048 px on the long edge, or over 4,000,000 pixels |
| Frame rate | At most 16 fps; steps 16, 12, 10, 8, 6 |
| Envelope | 600 x 800 px; further scales 0.85 and 0.7 |
| Quality steps | 85, 75, 65, 55, 45 |
| Soft target | 700 KiB |
| Normal cap | 1.5 MiB |
| Absolute cap | 4 MiB |
| Wait after the upload completes | 10 s, plus 3 s if progress was made |

- Duration is never truncated and looping is preserved. Quality degrades first, then frame rate, then dimensions.
- The animated thumbnail is used when it is at most 4 MiB and either smaller than the original or the original needs one (4 MiB or more, or oversized resolution).
- No thumbnail is attached when the original is under 4 MiB, not oversized, and the result is not smaller, too large or unavailable.
- A static thumbnail is a rescue path only, for an original that needs a thumbnail when generation fails or times out.
- Generation starts at file selection, in parallel with the upload, in a dedicated worker. It never blocks sending beyond the wait above.

## Emoji usage and suggestions

Only the user's own successfully sent events teach the system. Picker selections alone, other people's events and legacy recent-emoji counts do not count. Own events older than the first run of the tracker on that device are ignored.

| Action | Reaction score | Message score |
| --- | --- | --- |
| Emoji in a message or caption | 0.25 | 1 |
| Reaction chosen from the picker or shortcuts | 1 | 0.25 |
| Tapping an existing reaction | 0.5 | 0.125 |

| Item | Value |
| --- | --- |
| Half-life of both scores | 14 days |
| Tie-break | Most recent contributing use |
| Reaction shortcuts on hover | 3 |
| Reaction shortcuts in the message menu | 4 |
| Suggestions in the emoji picker | 20 |
| Suggestions in an empty autocomplete | 20 |
| History kept | 365 days and about 1.5 MB per account, as in 1.9, oldest dropped first |

- Each distinct emoji counts once per message, whether typed, pasted, autocompleted or custom. Quoted replies, code and URLs are not counted. An attachment's filename is not a caption.
- Reaction surfaces rank by reaction score; the composer picker and autocomplete rank by message score. A surface keeps its order while it is open. Search relevance is unaffected.
- Confirmed event IDs deduplicate retries and remote echoes. A retried send is dated at confirmation, not at the failed attempt.
- Removing a reaction or message reverses its contribution, including its age and weight.
- An edit keeps unchanged contributions and their timestamps. Editing a message that predates the tracker counts only newly added emoji.
- The variation selector is ignored when comparing emoji. Skin tone, gender and joined sequences are distinct. A regional-indicator letter counts alone; a flag pair counts as the pair.
- One client-level tracker covers messages, threads, captions, edits, queued sends and retries. Interface code never increments scores.

Sync:

- Each device writes its journal of uses to account data under `chat.dirac.emoji_usage.device.<device ID>`, a type no other device writes, encrypted with a key derived from the key backup's for that type. There is no plaintext fallback and no extra unlock prompt. A journal over 24 KB continues in parts, `chat.dirac.emoji_usage.part.<n>.<device ID>`, of 24 KB each; a use stays in its part, so a change rewrites one or two parts.
- A device writes only with the key of the backup the account uses now, which it checks with the homeserver before each write, since another device may have turned the backup off or replaced it. While it has none, or offline, learning continues in its local journal and syncs later. Writes are sent 2 s after a change and retried after 30 s, then less often, up to every 15 minutes.
- The journals that 1.9 wrote, `chat.dirac.emoji_usage.v1.<writer>.<chunk>`, are read and never written: those encrypted with the backup key once this device has it, those encrypted with secret storage once the user opens recovery on it, also when recovery was opened before they were found. A journal delivered again unchanged keeps what was decrypted of it.
- A device that has been missing from the account's devices for a day, on two readings, has its journal taken over by another device, which writes what it learned into its own journal. The old journal stays as it is: no device writes another's, so a device that comes back under the same ID loses nothing. A journal no device can read any more, after a new backup, stays as it is too.
- A new device needs the existing recovery key to read synced history. Resetting recovery can make older history unreadable there.
- An encrypted cutoff shared between devices stops an offline device from restoring discarded records.
- Only the tab that sent a reaction, or a persisted record of that intent, may classify it. Other tabs take the synced contribution. Pending records are removed on confirmation or cancellation and expire after a year. No message text is stored.

## Automated test coverage

- The pack media and avatar suites run in a desktop browser against mocked media endpoints. They do not run in the native Android, Linux or Windows webviews or against a live homeserver.
- Native notification icons and HEIC send and receive have no automated coverage.
