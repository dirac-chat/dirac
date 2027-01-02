# Changelog

This file lists the user-visible changes in every Dirac release, with the newest release first. Versions up to v1.9.2 were made before the project was published and have no downloads.

## [Unreleased]

## [v2.0.0-alpha.45] - 2027-01-02

### Unsent messages

- Before you log out or remove an account from this device, Dirac now warns you about any unsent messages, attachments, or edits you’d lose. If the check takes too long, no warning appears.

### Fixes

- When your server says your session has ended, Dirac now makes only occasional background checks for that account. If the server was mistaken, your session resumes automatically.
- If you close the Delete Message window before the deletion finishes, Dirac no longer closes the next window and discards what you’ve typed there.

## [v2.0.0-alpha.44] - 2027-01-01

### Fixes

- If your session expires or you’re signed out from another device, Dirac now keeps your unsent messages, files, and edits. When you sign back in to the same account on this device, the first one in each room shows as “Not sent.” Retry sends them all in order in that room. Delete removes only the first and lets you decide what to do with the next one.
- If a button appears or moves just as you tap or click, that press can no longer log you out, remove your account from this device, delete an unsent message, or answer a call by mistake.
- When you add an emoji or sticker to a pack, a notice about matching or similar images can no longer move the Add button just as you press it. The matches now appear below the buttons with their names.
- If someone changes their name or picture in a room while you’re viewing search results or Notifications, their picture now updates there right away.
- If your browser stalls while looking up a saved profile picture, Dirac now fetches it again from your server instead of leaving it blank.
- After clearing the cache with a room open, you can now scroll back to the start and see the room’s name, who created it, and the Invite Member button.
- In earlier 2.0 alphas, pressing Delete just as Dirac restarted in the background could delete a different message in the same room. Edits and reactions could also go to the wrong message. This could happen on the web or with a self-hosted server, and in the desktop and phone apps only after you cleared the cache. Dirac now either acts on the message you chose or tells you it can’t. If the Delete dialog or the list of reactions was already open, it now stays with the original message too.
- If Dirac restarts in the background while you’re editing a message, the edit stays open with what you’ve typed.
- Search results and Recent Mentions now reflect edits and deletions made during a restart.
- If Dirac restarts in the background after you’ve scrolled to the start of a room, older messages now load again as you scroll up. You no longer have to switch rooms and come back.
- When Dirac recovers from an error loading a room’s messages without restarting, the room name and creator stay in view at the start of the conversation, so the messages don’t jump. If older messages failed to load, the option to try again stays in view too.
- A room you read just as Dirac starts now stays read while you wait for the first sync. If your server refuses to mark it as read, Dirac shows it as unread right away.
- “Send Anyway” and “Share Anyway” now respond only after they’ve been in place for about a quarter of a second. If you’ve just scrolled, you may need to try again.
- Rooms you read or mark as unread while Dirac is starting up now stay that way, even offline.
- If you jump to an older message and scroll partway back down, sending a message now takes you to the bottom of the room so you can see what you sent.
- In the Linux app, you can now scroll up from the newest messages in a room on the first turn of the mouse wheel, even when your computer is busy.

## [v2.0.0-alpha.41] - 2026-12-31

### Calls

- In medium-sized windows, such as on a tablet held upright, the call and its controls now stay visible above the chat.
- In small windows, the call controls now appear at the bottom when pinned messages, Recent Mentions, or the room list cover the call.

### Fixes

- You no longer lose your place if the layout changes just as Dirac scrolls to an older message, or if the window resizes just as scrolling stops.
- In Safari and the Mac app, new messages now stay in view even when several arrive just as you scroll to the bottom of a room.
- On Android 13 and later, Dirac’s window no longer slides off the screen when the app restarts. On Android 13, you may still briefly see your wallpaper.

## [v2.0.0-alpha.40] - 2026-12-30

### Fixes

- Dirac no longer jumps back to the latest messages if you scroll up just after opening a room or press Escape as soon as you start editing an older message.
- In encrypted rooms, replies, the thread list, pinned messages, Recent Mentions, search results, unread counts, and notifications now reflect edits just as the conversation does. After you run alpha.40, older versions can’t read the data Dirac keeps for message searches.
- In the Linux app, you can now paste screenshots, pictures, and files copied from other apps into a room or thread. Use Ctrl+V, Shift+Insert, or Paste from the menu.
- On Linux, you can paste up to 512 MB of files at once. Dirac lists the files and folders it skips. For larger files, use Attach or drag them into the chat.
- On Android, if you tap a notification or share something with Dirac while it’s restarting, the app now opens the message or lets you send what you shared. It can still miss a tap or share just as the old window closes.
- If a call or system prompt interrupts a restart on Android, Dirac now comes back when you’re done. If you went to the Home screen, you stay there.
- In Safari and the Mac app, Dirac now usually keeps new messages in view when several arrive just as you scroll to the bottom of a room.
- In narrow desktop windows, leaving a room with the keyboard now moves focus to the next room in the list. If you leave the last room, focus moves up one row.

## [v2.0.0-alpha.39] - 2026-12-30

### Fixes

- Messages with unusual content now display correctly, even when you open a room at an older message.
- In a browser, you no longer have to retry a message sent in one Dirac tab just as you close or reload another.
- Polls now display correctly in the thread list, regardless of which app created them.
- If two people or devices using Dirac ask to verify each other at the same time, one request now stays open for the recipient to accept or decline.
- If your server refuses to unpin a message, the message now reappears in the list with the reason and a Retry button.
- Just after an encrypted message arrives, clearing the cache is now less likely to fail because your account is busy.
- When you use the keyboard to leave a room, focus now moves to the next room in the list or, at the end of the list, the previous one. In narrow windows, it can still jump elsewhere.

## [v2.0.0-alpha.38] - 2026-12-30

### Fixes

- When you quit the desktop app, the window now closes right away, even if Dirac is still waiting for your server. On a Mac in full screen, the window stays open until Dirac finishes quitting.
- When you follow a link to an older message in a thread, Dirac no longer shows the newest replies first or marks them as read. You can choose Jump to Latest while the message loads.
- If you select a quoted message in an open thread, the replies you’re reading stay in view while the original loads. New replies that arrive in the meantime stay unread.
- During a call, pinned messages and mentions no longer hide the chat when you open a thread or follow a message link in the same room.
- Dirac no longer signs you out when it runs in the background on Android or when you quit just before an update on Windows. This was rare and mostly affected older sign-ins.

## [v2.0.0-alpha.37] - 2026-12-29

### Fixes

- Dirac now downloads less message history when you open a room or follow a link to a message. More messages load as you scroll.
- If you reload or reopen Dirac while a message is still sending, the message no longer appears twice in the room.
- With chat open beside a call, the room name now stays visible. In narrower windows, a search button replaces the search field so it no longer overlaps the chat.
- Searching with chat open beside a call used to show no results. The results now appear in place of the chat while the call continues.
- During a call, links, search results, and notifications for that room now open the chat at the right message or thread.
- On Android, you no longer get signed out unexpectedly when you press Restart or when Dirac restarts on its own.
- If you keep Dirac in the Dock on your Mac, it now reuses the same icon when it restarts after an update or a change to your proxy settings. You may still see a second icon when updating to alpha.37.
- In Firefox, you can now see and hear people who join a call after others have left.
- On Linux, logging out of your computer or shutting it down could sign you out of Dirac. The app now waits for your session to be saved before it quits.
- If you host Dirac with Docker, stopping the container could sign people out. Docker now gives Dirac up to three minutes to shut down. If you use your own copy of `compose.yaml`, add `stop_grace_period: 3m` to the `dirac` service.

## [v2.0.0-alpha.36] - 2026-12-29

### Fixes

- You no longer lose your place in older messages when you resize the window, open or close a side panel, or turn your phone or tablet.
- If a search result or link points to the wrong thread, Back now returns you to where you started. If you switch rooms while the message loads, you stay in the room you chose.
- On a Mac, a right-click, Control-click, or two-finger tap on the text of a message now opens Dirac’s message menu. If you select text first, you still get the usual menu with Copy.
- If you join a room or sign in while a call is in progress, you can now see and join the call even on a new device. For larger calls, the room list may show too few participants until you open the call.
- On Android 10, Dirac’s restart screen now stays visible until the app reopens. Previously, the display could briefly go black or show your home screen.
- On Android, if Dirac’s restart is interrupted, the app now waits until the screen is on before trying again.

## [v2.0.0-alpha.35] - 2026-12-29

### Fixes

- In rare cases on a poor connection, others in a call couldn’t see or hear you. Dirac now tries again automatically to get your audio and video through.
- While your server was restarting, Dirac could report a linked message as missing, cancel an edit, or leave a gap in the conversation. It now tries again automatically.
- If you start adding an account in one tab or window and open it in another, pressing Cancel in the first no longer signs you out.
- If you cancel a sign-in and Dirac can’t remove the account from your list right away, it now keeps trying automatically.

## [v2.0.0-alpha.34] - 2026-12-29

### Fixes

- If Dirac can’t load its configuration at startup, it now keeps trying on its own and opens as soon as it can. It tries again immediately when you’re back online or return to the page.
- If you choose Continue without waiting for the configuration to load, links to rooms now work even after you reload the page.
- When you sign in or add an account, Cancel now takes effect immediately. Dirac won’t add the account even if your server replies just as you press Cancel.
- A room you marked as unread and then read just before closing Dirac now stays read when you reopen the app, even if your server didn’t respond in time.
- When you mark a room as unread again before Dirac finishes syncing, it now stays unread on the device you’re using, just as it does on your other devices.
- If a search result is the first message in a thread or an edit of it, Open now takes you to the thread, even in encrypted rooms. Back returns you to the results.
- When a link or search result points to a missing message, Dirac now says “The message could not be found.” If you switched rooms while waiting, you stay in the room you chose.
- With Zoom set above 100% in Appearance, the app name and logo now move above the sign-in, registration, and password reset forms when space is tight.
- At larger text sizes, the picture viewer now switches to compact buttons when the labels won’t fit.

## [v2.0.0-alpha.33] - 2026-12-28

### Fixes

- Scrolling through messages with a mouse is smoother in the Windows app and in Chrome, Edge, and other Chromium-based browsers.
- When you follow a link to an older message or choose Open Old Room, Dirac now keeps your place while it waits up to ten seconds for newer messages to load.
- If you set the text size above 100% in Appearance, Dirac now shows fewer columns when needed to make room for messages.
- Menus now fit even in a small window or with large text. You can scroll to reach every option.
- When you make the window narrower, menus and the emoji board stay open. The emoji search keeps what you typed.
- In Settings, you can keep typing in the same field after narrowing the window.
- When confirming your identity, you can now press Escape to cancel at any step. On a phone, if you’ve typed in a field, the first press leaves the field and the second cancels.
- Screen readers now announce why Dirac couldn’t log you out.
- A row of link previews under a message no longer jumps to the end when a picture loads. The first preview no longer flickers when a second one appears.

## [v2.0.0-alpha.32] - 2026-12-28

### Fixes

- When you resize the window or turn your tablet, dialogs stay open and keep what you typed. Back closes the dialog and leaves you in the room.
- You also keep your place in a PDF or text file, and an open picture keeps its zoom and position.
- When you create or edit a poll in a short window, you can now scroll to reach all the options.
- If you’ve typed in a dialog such as "Join with Address", you can now close it with two presses of Escape. It sometimes took three.
- You can now start typing a reason as soon as you choose Delete or Report on a message without losing the first few letters.
- When a request to verify another device appears, the last few letters you typed stay in the message box. Pressing Escape just before the request appears no longer dismisses it.
- In encrypted rooms, search results now highlight words you put in quotation marks.
- If you press Open on an edited message in search results and go elsewhere before it loads, Dirac no longer takes you back to that message.
- If a room becomes encrypted while you’re searching, you can now sort by Oldest without reopening the search.
- Screen readers now announce "Message Search" as a heading and "Search" as the name of the search field.
- If you press Retry and then delete the message while it’s still sending, Dirac no longer shows "Failed to resend the message".
- On Android, videos you attached or shared to Dirac sometimes had a black preview. The preview now shows a frame from the video.
- In the picture and PDF viewers, Zoom In now takes you all the way to 500%, even from 490%.
- In the picture viewer on a computer, screen readers now announce "Toggle zoom" along with the current percentage.
- If a room’s emoji pack changes while the emoji board is open, the other emoji in the pack stay in place.

## [v2.0.0-alpha.31] - 2026-12-28

### Fixes

- On Android, Dirac could occasionally open to a blank screen, for example after you changed the system font size. It now recovers on its own.
- In Safari and the Mac and Linux apps, pressing Back right after opening a notification for another account now takes you back to your previous room even if the message fails to load.
- In Safari on a Mac and in the Mac and Linux apps, clicking an account's initial now works even if its picture appears mid-click.
- Browser notifications no longer linger after you read several mentions in a thread or open a message just as its notification appears.
- On Android 12 and 12L, the startup screen now uses the light or dark theme you chose in Dirac even if your phone uses a different theme. If you chose yours before this update, the fix takes effect the second time you open Dirac.

### Member lists and room headers

- Member search now ranks exact last names ahead of partial matches within each role. Searching for "Marsh" puts "Cleo Marsh" ahead of "Marshall".
- When the member list is beside the room, hover over the abbreviated member count to see the exact number.
- On tablets and in windows of similar width, the last row in the member list is no longer cut off.
- Screen readers can now announce each member’s position in the list, such as "3 of 120".
- Room names in Arabic and Hebrew now read from right to left at the top of the call chat.

## [v2.0.0-alpha.30] - 2026-12-27

### Fixes

- On desktop and Android, choosing "Restart" when Dirac is waiting for a reply now keeps unsent attachments, including files shared from another app. Dirac asks before restarting if it can’t keep the files or a message is still sending.
- After an update, the text you were reading no longer jumps up a line when the sender’s name moves to an earlier message.
- In Safari and the Mac and Linux apps, an older message no longer slides down if its link preview fails to load.
- When you're the only person in a room, the member list now says "1 Member".
- When chat is open beside a call, the Members button no longer looks selected. Press it to replace the chat with the member list.
- If an attachment takes a while to load, it now appears above the message box with a spinner. You can remove it and send your message without it, even if you’ve already pressed Enter.
- When you open a room, the message box now shows what you left unsent in another browser tab and leaves out what you already sent there. If you have drafts in both tabs, Dirac keeps the text from both.

## [v2.0.0-alpha.29] - 2026-12-27

### Opening Dirac in a browser

- If you opened app.dirac.chat during an update, the page could stay blank even after repeated reloads. It now opens normally again.
- Dirac now retries even if your connection drops just as you open the page. If all five retries fail, reloading the page gives Dirac five more tries.
- On a slow connection, Dirac now restores your drafts and unfinished edits if the page reopens within five minutes of an update, up from one minute.
- If you host the web client yourself, update your nginx or Caddy configuration using the new sample. Files have moved from `assets/` to `static/`, and the Content Security Policy includes a new script hash.

### Finding your place in a room

- When you open a message from a link, reply, search result, pin or mention, it now appears in the center of the screen and stays there as the surrounding messages load.
- After you open an older message, the room no longer goes blank for a moment as you scroll down to the latest messages.
- After an update, the message you were reading no longer shifts up or down as earlier messages load.

### Sending files

- If you leave a room and come back while an attachment is still loading, pressing Enter no longer sends your text without the file. Dirac waits and sends them together.
- Previews of large animations no longer turn into still images if you leave the room right after sending them.
- In a browser, Dirac no longer loses unsent attachments if it updates while the room is still loading or if you don't open the room between updates.

## [v2.0.0-alpha.28] - 2026-12-26

### Pictures and custom emoji

- In Settings > Media > Loading, choose "Never, even for profiles" to load pictures and videos in messages manually. This also hides profile, room and space pictures, banners and role icons, even those already on your device. Notifications and new calls show initials.
- On a profile, "Show pictures" reveals the picture and banner until you close it.
- Custom emoji appear as names, like `:tea:`. Tap or click a name to show that emoji everywhere until you close Dirac.
- With this setting, quick reactions use only standard emoji. When you type `:`, suggestions show the pack name beside custom emoji that share a name.
- "Never" is now called "Never in messages". If you used it, you keep the same setting.
- Stickers waiting to load now have a frame, and the View button on link previews sits in the center.

### Calls and encrypted messages

- Answering a call now resets the limit of three unanswered calls in ten minutes from the same person in the same chat. Previously, a fourth call could come in silently even if you answered the first three.
- If you signed in with alpha.6 through alpha.26, you now get the fix for unreadable encrypted messages without signing in again. The fix applies only to new messages.

### Opening Dirac in a browser

- If Dirac can't finish loading in your browser, it now reloads the page automatically up to five times. The wait between attempts increases from 1 to 30 seconds.

## [v2.0.0-alpha.27] - 2026-12-26

### Threads and sending messages

- Fixed a problem that could leave messages unreadable on a device you recently signed in to, especially the first message from someone. The fix doesn't recover messages already affected.
- A message sent just as you open a thread no longer goes to the room by mistake. If you switch back to the room and send right away, your message no longer lands in the thread.
- When you choose "Reply in Thread", the thread opens as soon as you send your reply. Your next message goes there too, even if the reply is still sending.
- If a thread reply fails, you can retry it in the thread. Removing or canceling it puts the text, quote and files back in the thread's message box.
- If a message gets stuck after you switch networks or lose your connection, the desktop and Android apps usually try again after about 3 seconds. Previously, the message could stay on "Sending" for nearly half a minute.
- When your homeserver recovers from a brief overload or restart, Dirac reconnects sooner and sends any waiting messages.
- When you create an unencrypted room or direct chat, messages, files and reactions usually go out right away. Previously, they could take 15 seconds, and calls you made during that time wouldn't ring.
- A room or direct chat you just joined no longer turns back into an invitation and rejects your first message or file. Rooms you leave no longer reappear briefly.
- If you send a message right after jumping to a mention, pinned message or search result in the same room, your new message stays in view.
- After you press Retry, you can still delete an unsent message or cancel an edit while you wait.
- Files you attach to your next message no longer cover the error or buttons for a previous one. You can scroll through all the files you picked, even with the keyboard open.

### Writing on Android

- Typing `@`, `#`, `:` or `/` at the start of a message or a new line now opens suggestions even on keyboards that underline the word you're typing. The list updates as you type or delete letters.
- After you pick a suggestion, the next word no longer jumps in front of it.
- You can now send a one-word message without adding a space at the end, even if your keyboard is still suggesting corrections.
- Dirac now starts saving your draft and showing the typing indicator as soon as you type the first letter.

### Profile, room and space pictures

- You can now crop your profile picture or the picture for a room or space before you upload it. Drag and zoom to fit the part you want inside the square, then choose "Use picture".
- Use the arrow keys to move the picture, `+` and `-` to zoom, and Enter to accept. Escape keeps the previous picture.
- Cropping preserves transparency and animation in GIF, WebP and PNG files. If Dirac can't crop an animation, you can still use the whole file and Dirac will show the center.
- Photos taken with your phone turned sideways appear upright. If Dirac can't read a picture, it tells you before you upload it.

### Reading, searching and editing

- When you repeat a search, you no longer have to scroll up to see new matches, even if the search takes a while.
- On phones and tablets, opening a message to edit it keeps its line breaks, lists, quotes and code blocks. Canceling the edit restores your draft with its own formatting.
- "Edit Message" now works in narrow desktop browser windows. If you leave the room or reload while a saved edit is waiting to send, the editor no longer reopens.
- "Copy Text" now works on formatted messages that have no plain text version.
- Bold text in Arabic, Hebrew and mixed-language messages stays in the right order, including in search results and pinned messages. Superscripts and subscripts stay readable even when nested.
- When two people share a name, replies on narrow screens now show the start of the name and the end of the homeserver address to help you tell them apart.
- In the Compact layout, scrolling through long conversations uses less processing power. On phones, Cancel now lines up with the unsent message above it.
- The menu for one picture in a group now has the same spacing as the message menu. Closing it with the keyboard returns focus to its button.
- If several reactions to the same message fail for the same reason, you only have to dismiss the error once.

### Other changes

- If your connection is slow or drops briefly, Dirac keeps trying to ring the person you're calling. It stops if you hang up.
- Fixed a problem that could make you miss a call or verification request sent just before you joined a room.
- On Android phones, the call controls now sit above the phone's navigation bar.
- After an update, Dirac explains when a browser tab will finish loading if another tab is still in a call or sending messages or files.
- The Christmas theme is gone. If you had it on, Dirac is back to your usual theme.

## [v2.0.0-alpha.26] - 2026-12-25

### Calls and the room list

- On Android, making or answering a phone call puts your Dirac call on hold. You stay in the call, but no one in it can see or hear you, and you can't hear them. When the phone call ends, your Dirac call resumes automatically with your microphone and camera as you left them.
- When you reopen Dirac in a browser, your rooms and spaces appear right away as you last saw them. You can open a room and start typing while messages load and unread counts catch up. After you sign in or clear the cache, the list still needs to load once.
- On Android, Dirac could occasionally stop receiving new messages when you returned to the app. You no longer have to switch away and back again to get them.
- You can now start and join calls on homeservers that publish their call servers only in the newer Matrix format.

### Writing and editing messages

- If a message changes on another device while you're editing it, Dirac warns you before you overwrite the newer version. Saving without changes no longer sends an edit.
- You can now read and edit drafts that left the message box blank after you pasted text from another app.
- Copying a list from the message box keeps each item on its own line. Custom emoji copied as plain text appear by name, like `:wave:`.
- Keyboard shortcuts for bold, italic and other formatting now work on Russian, Greek and other keyboard layouts without Latin letters.
- Mention suggestions now find people whose names start with `@` or contain a colon.
- Editing preserves blank lines in code blocks and formatting within inline code. Lines that look like Markdown headings or lists no longer gain a backslash with each edit.
- When you edit a message, Markdown links to `matrix.to` stay links. A room link with spaces around `@room` no longer triggers a room-wide mention.

### Sending messages and commands

- If you take back a message, edit or reaction while it's sending, Dirac now remembers to remove it even if you close the app before the server replies. If it appears in the room within 60 days, Dirac removes it for everyone.
- When `/invite`, `/join`, `/leave` or `/unban` succeeds for only some people or rooms, Dirac shows which ones failed and leaves just those in the message box to retry. Repeated names count once.
- If `/myroomavatar` can't restore your account picture, you keep your current picture in that room.

### Signing in and resetting your password

- Choose "Resend Email" to get another verification link when you register or reset your password. If you have to wait, Dirac shows how long. You can still use the link you already have.
- Dirac explains why a password reset failed and what to do if the server didn't confirm whether your password changed.
- If your homeserver rejects your email address during registration, you can correct it without starting over.
- Sign-in, registration and password reset links can fill in the form even when they don't name a homeserver. A link for a homeserver you can't use here leaves the form empty.
- You can now sign in with your full Matrix ID even if the homeserver name contains capital letters.

### Reading and reacting

- "Seen by" shows when it's checking who read a message. If a new message arrives and Dirac can't update the list, you'll see a note that the list is for an earlier message.
- In the list of reactions to a message, use Left and Right to move between reactions or Home and End to jump to the first or last.
- Profile banners and custom emoji in messages and reactions now appear even when automatic loading is off for pictures and videos.
- If a profile banner is missing, Dirac checks again when you reopen the profile after two minutes. Previously, a new banner could take up to an hour to appear.
- Tapping a sticker, custom emoji or reaction just as its picture loads now works on the first try.
- On touchscreen computers, hovering over a message shows its buttons again after you close a menu you opened by touch.
- On phones, long names and user IDs in replies no longer overlap the quoted text. Screen readers now announce "Seen by", "Select Text" and "Delete Message" by name.

### Rooms and spaces

- If Dirac can't load a room's name and topic on the join page, it tries again when you return to the window.
- After a room upgrade, "Join Old Room" can now find the old room through other servers if your own doesn't know it. If joining fails, Dirac tells you why.
- The Join button keeps keyboard focus while you join a room. On phones, Back stays available while a room you just created opens.
- On tablets, you can start typing a room address as soon as the dialog opens. Resizing the window keeps the address you typed.
- Jump to Time opens with the selected date and time in view. Use Left and Right to move between columns.
- Dirac no longer offers to unban someone, delete their messages or end their polls when the room's permissions would prevent it.
- You can unpin a deleted message, but the menu no longer offers to pin one.

## [v2.0.0-alpha.25] - 2026-12-25

### Calls on Android

- You can now turn off the screen or switch apps during a call. If your camera is on, others can still see you. To keep the call going in the background, Dirac needs microphone access or an active camera.
- A silent notification shows the person or room and how long you've been on the call. Tap it to return to the call. You can mute, unmute or hang up right from the notification.
- Use the button beside the camera to switch between the earpiece, speakerphone and a headset. By default, Dirac uses a connected headset. Without one, it uses the earpiece for direct chats with your camera off and the speakerphone for other calls.
- When you use the earpiece for a voice call, the screen can now go dark as you hold the phone to your ear.
- Dirac now asks other apps to pause music during a call. Playback may resume when you hang up.

### Writing messages

- Selecting someone named "room" from the mention list now mentions just that person. It could previously alert the whole room.
- Pasting from some apps could leave the message box blank even after you reopened the room. Dirac now falls back to plain text when it doesn't recognize the formatting.
- When you type quickly and press Tab, Dirac now uses the whole word to pick a suggestion instead of leaving the last letter behind. This also works when you edit a message.
- When you're typing in Japanese, Chinese or Korean, Dirac's suggestions no longer take over Tab and the arrow keys while you're choosing a word.
- In the message box, quote bars, bullets and list numbers now appear on the right in languages like Arabic and Hebrew.

### Sending and deleting messages

- In a browser, Dirac retries messages sooner if you switch networks while sending, even if the connection drops several times in a row.
- Fixed a problem that could leave a message or reaction visible to others if you removed it while Dirac was trying to send it again. If Dirac already knew it had arrived, it can now finish removing it after a restart.
- When you return to Dirac, it can reuse the room's member list more often, saving another download before you send an encrypted message.

### Rooms and spaces

- In a browser, the room list appears sooner when you open Dirac, especially if you've joined many rooms.
- If you close the dialog while adding rooms or subspaces to a space, Dirac now tells you which ones it couldn't add. You can retry just those, even after switching accounts.
- If you can't join a room, its error no longer appears in the next room you open.
- In Jump to Time, switching between dates in standard time and daylight saving time no longer shifts your chosen time by an hour. The date picker also opens if the room's creation date is invalid or in the future.
- In some older rooms, Dirac showed admins as members and hid their controls. It now shows the correct roles and role changes, and no longer offers to delete a role someone still has.

### Labels and notices

- If your homeserver doesn't support starting calls, the call button now explains that you can still join one.
- Dirac gives clearer instructions when you need to sign in again, a call fails or a PDF needs a password.
- With larger text, long page titles on phones and selected options in Settings now wrap onto as many lines as they need.

## [v2.0.0-alpha.24] - 2026-12-25

### Calls

- Calls now ring for all your signed-in accounts. When a call is for another account, you'll see its name and picture. Choose Voice or Video to switch accounts and answer, or Decline to stay where you are.
- Each incoming call has its own card. If you've silenced an account on this device, its calls still appear in Dirac without ringing or sending a notification.
- Opening a voice room with a double-click no longer joins the call or turns on your microphone.
- If Dirac can't use your microphone or camera, its button shows it's off and a notice tells you what to do. You can use one even if the other is blocked.
- If a call can't connect after several tries, the error and Retry button stay on screen. If Dirac can't reach your server's call relay, you'll see a notice even outside the room.
- On larger screens, the call bar now shows who's speaking even if their picture loads late.
- In a browser, Dirac asks before you close or reload a tab during a call.

### Opening messages and links

- When you open a message from a link, notification, search result or reply, it appears right away if it's already on your device. It stays in view while the surrounding messages load.
- In a browser, a notification still opens its message after you close or reload the tab that showed it.
- If a link takes you to a page that doesn't exist, choose "Go to Home" to get back to your chats.

### Android and mobile browsers

- The Android app can now ring if a call starts within 30 seconds after you switch to another app. The notification shows who's calling. Tap it to open the right account and chat. Calls still won't ring when the app is closed.
- You can change the ringtone under Calls in Android's notification settings for Dirac.
- Chrome on Android now shows message and invitation notifications when you allow them.
- On a phone in landscape, you can scroll to every page in Settings.
- In Safari, you can turn your iPhone sideways and type in a thread without the page jumping or the keyboard covering the message box.

### Several accounts and notifications

- The unread indicator on your browser tab, taskbar or Dock now includes your other accounts, except those you've silenced on this device.
- Back and Forward take you between accounts without flashing a loading screen. You can switch back to an account even if the last link you opened there was invalid.
- Add Account now accepts a sign-in submitted as soon as the form opens, for example by a password manager. If the form is no longer active, Dirac tells you how to start over.
- On desktop and web, you get alerts for the open room when Settings covers it or when you've been away for a while.
- A new invitation now triggers an alert on desktop and web even if another invitation disappears at the same time.

### In the browser

- If your browser stops syncing messages to free up memory, Dirac reconnects automatically. Your conversation and draft stay on screen. After repeated interruptions, choose "Try Again" to skip the wait.
- Fixed a problem in Firefox that could leave messages, read receipts and "Mark as Read" stuck on some servers, especially with several accounts or a shaky connection.
- After a reload, "Seen by" no longer leaves out people who read a message and then read replies in a thread.
- Message and invitation sounds work in more browsers. Settings tells you if your browser can't show notifications.
- Diagnostics in Settings > Developer Tools now include activity from before you reloaded the tab. Signing out clears the text of recorded errors.

### Search, emoji and typing

- Find Rooms opens and searches faster with thousands of rooms. The emoji and sticker picker also opens, searches and scrolls more smoothly with large collections.
- Unnamed emoji packs use their room's name and update when the room is renamed.
- In Find Rooms and when choosing where to share, pressing Enter right after typing selects the first match as soon as it's ready.
- Pressing Enter to confirm a word, for example in Japanese, no longer opens a room or submits the field at the same time. This also works in Safari.
- In Firefox, accented letters and words entered with an input method no longer disappear from poll questions or answers.
- On phones and in narrow windows, Back restores the search words that match the results, even if your keyboard added a space at the end.

### Rooms and spaces

- In rooms that many people have left, Dirac downloads less data when you send your first encrypted message after a restart.
- In the member list, "Left" and "Kicked" show the names already on your device while the rest load. If that fails, you can retry.
- If Dirac can't pin, unpin or move a pinned room, you can retry from the notice. Dirac also tells you if it can't save a change to your spaces or folders in the sidebar.
- Spaces and folders stay where you put them while Dirac saves the new order. Dragging a space inside an open folder puts it where the line shows.
- Moving a space into or out of a folder with Alt+Up or Alt+Down keeps keyboard focus on that space.
- In the room list, screen readers announce when someone is typing, which rooms are muted and which notifications you've chosen.
- If you select the same room, space or account again, Back still works on the first press. Returning to a space or account no longer reopens a room you've left.
- `/disinvite` now cancels only pending invitations. It used to remove people who had already joined the room. Dirac now tells you who has already joined or has no pending invitation.

### Messages and settings

- Links to people now open their profiles in Dirac even when the link starts with `matrix:` or includes a list of servers.
- Reply previews and pinned messages now follow the text direction in languages like Arabic and Hebrew.
- Dirac shows plain text when it can't read a message's formatting. Messages with missing or invalid attachment details now appear as "Broken message" instead of disappearing.
- When you choose a profile banner, Save becomes available once the picture loads.
- Settings, warnings and error messages are clearer throughout Dirac, especially when you change your Recovery Key or delete an account.

## [v2.0.0-alpha.23] - 2026-12-24

### Desktop and web

- Fixed a problem introduced in alpha.16 that could keep Dirac from starting in Firefox or prevent parts of the screen from loading in other browsers. It could also affect the Windows and Mac apps just after you turned on your computer.

## [v2.0.0-alpha.22] - 2026-12-24

### Settings across devices

- Your theme, chat layout and other preferences now follow you to other devices. Zoom, time zone and notification sounds stay local.
- If a device has different settings, you can use the synced settings or keep that device separate.
- When you start syncing a device, Dirac adds its keywords to the ones already on your account.
- Dirac keeps stricter privacy choices you made in older versions, such as turning off read receipts or disabling link previews in encrypted rooms.
- Choose which account stores shared preferences. Each account keeps its own keywords, alert levels and privacy settings.
- Dirac encrypts settings such as keywords and read receipt preferences so only your verified devices can read them.
- If you have several accounts, the ring around the selected account's picture in Settings is now even on all sides.

### Room notifications

- Choose alerts for messages, mentions and keywords from a room's Notifications menu. On phones, it opens a full page.
- Each option explains what it does. "Usual" shows which of your general settings apply.
- Rooms muted in another app stay muted here even with room sync off. Unmuting one here lifts the mute on your account too.
- Unread and mention counts update when a message or an edit is deleted.
- When several messages arrive at once, unread counts stay accurate and you get a notification for each message that matches your settings.
- On desktop and web, message alerts sound at most once a second per account.
- "Mark as Read" for a space or several rooms now includes replies in threads.
- Tapping or clicking a notification opens the right account even if it's still loading or the Android app was closed.
- When you reconnect, Dirac alerts you to invitations that arrived while you were offline.

### Emoji and stickers

- Use "Add to your pack" to save custom emoji and stickers from messages and reactions.
- In the picker, right-click or press and hold a custom emoji or sticker to see it before adding it.
- Dirac shows similar pictures already in your pack and suggests a new name if the original is taken.
- The pack editor now labels the buttons "Compress all" and "Compress picture" and explains next to each picture why compression was skipped or failed.

### Profiles and verification

- When names look alike, user IDs help you tell people apart in chats, calls, notifications, search results and lists of people.
- After you restart Dirac, Home and notifications show people's updated names even before you open their rooms.
- A room's pinned messages and mentions now show each sender's current profile picture.
- You can scroll to the end of a long member list without jumps or sudden stops.
- If someone's identity changes after you verify them, Dirac offers "Verify Again" on their profile and in encrypted rooms you share.
- Messages in those rooms wait on your device. Verify again to send them automatically, or choose "Send Anyway" or "Delete".
- Dirac asks before you join a call in one of those rooms.
- If their identity changes during a call, Dirac alerts you without interrupting the call. You decide whether to share new call keys with them.
- You can still invite them to an encrypted room. The invite window and their profile tell you when Dirac is waiting for your approval to share earlier messages.
- When someone you previously verified invites you to a room, you can read the history they share even if you reset encryption on the device you're using.

### Messages and calls

- If a message reaches the room but still looks unsent, Dirac now sends any edits or deletions to the room when you reconnect.
- If your server rejects an edit, Dirac tells you the edit failed and shows the message as others see it.
- If you close the thread list and reopen it right away, your threads stay in view.
- Dirac now loads missing messages from just before you joined a room.
- New devices can read more of the encrypted messages sent just after sign-in, even when the server is slow to sync its device list.
- On Android, messages that don't need new keys can still arrive in the background while your server has trouble syncing encryption keys.
- Notices stay in the room they belong to, even if you can't post there. If you're elsewhere, they wait until you return.
- You can see download progress and cancel downloads in rooms where you can't post.
- If you resume an edit and the original message is gone, Dirac tells you where to find your text.
- In Safari and the Mac app, the message box no longer disappears when you shorten a draft.
- Before installing alpha.22 on Mac or Windows, copy any unsent text or unfinished edits in the open room. Starting with this version, the desktop app restores drafts and reopens unfinished edits after you quit or update Dirac.
- When you close a dialog, keyboard focus returns to the item whose menu you used, even in a slow browser.
- Resizing the window or rotating a tablet no longer interrupts an account switch. Browser notifications you received before the resize still open the right page.
- If you start creating a room or space from a space's room list, the form stays open when you rotate your phone.
- If you open a room from a space and rotate your phone, press Back once to return to the space and again to reach Home.
- The call window catches up when many changes happen in a room at once.

### Double-clicks and double taps

- Accept, Decline, Join and Unpin affect only the entry you chose.
- In polls that allow several answers, the second click or tap no longer undoes your vote.
- Dirac waits for a separate press to confirm actions like leaving a room, signing out or ending a poll.

## [v2.0.0-alpha.21] - 2026-12-24

### Home and new chats

- With no room open, Home shows unread and recent chats from all your spaces, each with its latest message.
- On a new account, Home offers shortcuts to start a chat, find or create a room and set up your profile.
- In New chat, search by name among people you know or expand the search to your server.
- If you already have a direct chat with someone, New chat opens it for you.
- New direct chats have encryption on by default. You can turn it off before you start.
- Share your profile link from New chat.

### Notifications and invitations

- On the Notifications page, messages are grouped by room. Select a message to open it in the conversation.
- Rooms stay in place as you read. Choose Refresh to put the latest activity first.
- Switch to "Mentions" to narrow the list. "Mark all as read" applies to every room listed.
- If Dirac can't refresh the list, you can still read what's there.
- Replies in threads now follow your notification settings for mentions, your name and keywords.
- Open a notification from a thread to go straight to the reply.
- On Android, you'll see fewer generic alerts while encrypted edits and thread replies load.
- Invitations from people you share a room with come first. Likely spam stays in a collapsed section at the bottom.
- Each invite shows the sender, time and any note. For unfamiliar senders, you see their full user ID without a picture.
- Invite several people by name and see who's already there, invited or banned. If an invitation fails, you'll see why.

### Settings

- Settings opens on its own page and keeps your place in the chat. Search by name or by what you want to do.
- Change settings for any account without switching accounts. Shared settings and those for this device have their own sections.
- Set alerts for direct chats, rooms, mentions, your name, @room and keywords in one table.
- Choose which accounts can notify you on each device.
- Manage blocked users, hidden media and silenced mentions in one list under Privacy.
- See how much space each account uses in Storage. Clear its cache or manage saved pictures and the search index.
- Preview changes in a sample chat under Appearance. You can also set your time zone there.
- Choose System, Light or Dark under Appearance. Picture viewer options are in the viewer itself.
- Room and space settings separate personal choices from changes everyone sees. You can view settings you can't edit.
- Room alerts and hidden media lists sync across devices unless you've chosen to keep separate settings.
- Offline changes to room alerts and hidden media sync when you reconnect, even after a restart.
- If you change different settings in two windows, Dirac saves both changes.
- After you sign out of your last account, old preferences stay cleared.
- Reloading or clearing the cache brings you back to the same settings page.

### Finding and creating rooms

- Browse Rooms replaces the Lobby. It lists rooms in a space and its subspaces. Rooms you've joined appear right away.
- Search larger spaces by room name or topic, or show only rooms you haven't joined.
- In "Arrange rooms" you can reorder rooms and groups by dragging or using arrows, even on a phone.
- Move a room from one group to another without leaving the page.
- Space managers can remove entries for rooms they can't open.
- Add or create the first room right from an empty space.
- Open Explore Rooms from Home to find public rooms, starting on your own server. It replaces Explore Community.
- Switch tabs to try the same search on another server. Servers you add stay until you remove them.
- Paste a room address or link into Explore Rooms, or scroll to load more results.
- One form lets you create a room or space, choose a picture and see which space you're adding it to.
- New chat and voice rooms are encrypted by default unless they're public. You can turn encryption off before creation.
- For public rooms and spaces, Dirac suggests an address, checks it as you type and offers to list it in Explore Rooms.
- If part of the setup fails after you create a room or space, retry just that step.
- A newly created room shows that it's opening while you wait for your server.
- The shorter add menu lets you create a space on a phone again.
- Before you leave, Dirac names the room or space and tells you if you'll need an invitation to return.

### Profiles and members

- A new profile card shows the person's picture, status, role and rooms you share. On a phone it slides up from the bottom.
- With several accounts, you can see which one you're using to view a profile.
- On servers that support profile banners, you can add and crop a still or animated picture.
- Animated banners stay still with reduced motion.
- Look for "Hide media" in both the message menu and the profile card.
- On phones, the Members button appears in the room header when it fits. Otherwise it's in the menu.
- Names stay in place while you browse the member list, even as people join or change names.
- Member search finds all matches even in rooms with over 1,000 people. You can filter by requests to join too.
- Profiles show requests to join, plus who invited, kicked or banned someone, when and why.
- Profiles wait for membership details before offering actions like Invite or Ban.
- A double-click or double tap on Invite, Cancel invite, Unban or Unblock counts once, even on a slow connection.
- Review a kick, ban or report before confirming. Dirac warns you about role changes you can't undo.
- Changes to roles, permissions and other room or space settings preserve recent edits to other fields.
- If a role change fails, the reason appears beside the role.

### Writing messages

- Dirac saves edits when you leave a room or reload. Choose "Resume editing" if the edit stays closed.
- If the original changes, Dirac lets you know. If you can't edit it anymore, your text goes into the message box.
- When you cancel a send or remove a failed message mid-draft, "Put back" restores its text and files once the box is empty.
- A failed command returns to the message box or, if you're typing there, stays in the error notice.
- Text after `/poll` becomes the poll question.
- What you type while Dirac is busy stays in the message box if a dialog opens on its own.
- File names like `my_file_name.txt`, rows of asterisks and sums like `2 * 3 * 4` keep their punctuation.
- Bold works inside italics, and inline code works inside links, spoilers and other formatting.
- Inline code can contain backticks if you put more of them on either side.
- Markdown links work with addresses that contain parentheses.
- Editing a message from another app keeps line breaks, paragraphs, list items and table cells separate.
- Editing formatted text preserves underscores and backslashes.
- You can send and edit long logs and tables with thousands of punctuation marks.

### Reading messages

- In message search, you can pick a name right away, even with hundreds of rooms. More names load below.
- Repeating a search in a room now finds new messages, whether you press Enter again or reopen search.
- Reloading Dirac keeps your place in the search results beside a room.
- Scrolling up with the mouse wheel works even as new messages arrive.
- Older messages appear as soon as they load, without another scroll or a jump down the page.
- Scrolling down from an old message takes you through the latest replies and keeps up as new messages arrive.
- As soon as a room opens, you can click or right-click a message, even near the start of the chat history.
- A message menu stays in the same order while open and closes if the message disappears.
- "Copy Text" and "Select Text" preserve lists, quotes, code and table columns.
- Right-to-left text keeps its direction and punctuation in messages, lists, quotes, names, room topics and notifications.
- Wide tables scroll sideways and have lines between cells. Deeply nested lists and quotes fit on phone screens.
- Messages keep their line breaks when formatting can't be displayed. Reply previews keep paragraphs separate.
- Spoilers stay covered in previews. Notifications show "Spoiler" even for spoilers spanning several paragraphs.
- Room mentions show the room name or address. Links keep their custom text and formatting.
- Dirac asks before opening a link whose text shows a different address from its destination.
- Code blocks show the file name or language. Inline code keeps its style when a language is specified.
- Dirac adjusts hard-to-read text colors for your theme and keeps the original hue.
- Custom emoji keep their proportions. Ordinary text between colons stays at normal size.
- The reaction list updates while it's open. A divider separates reactions written in words from their counts.
- "View emojis" opens in the center of the window on a computer.
- "View Source" opens immediately, even when the source takes time to load.
- Dirac tells you if it can't copy file contents, message source or an event ID.
- If a report fails, you can try again with the reason you already typed.
- At midnight, the previous day's messages switch to "Yesterday" automatically.

### Rooms, spaces and threads

- After a burst of activity, the room list keeps showing the latest message in each room and sorting chats by activity.
- Changes to your name and picture keep showing up even when many updates arrive together.
- Rooms appear in the right spaces with pins in place as soon as you start Dirac or switch accounts.
- Long lists of pinned and muted rooms show every room without gaps.
- Collapsing the pinned section leaves unread rooms visible.
- A closed folder counts a room only once, even if several spaces include it.
- Unread messages show up at startup even while Dirac is reconnecting.
- "Mark as Read" clears unread dots and mention counts for thread replies too.
- Spaces keep their order. Rooms, chats and threads stay in order when names or times tie.
- A room's menu and keyboard focus follow it when it moves in the list.
- Using a menu on the sidebar no longer opens Home or a space along with it.
- Dirac tells you if it can't copy a room or space link and lets you retry from the space menu.
- Leaving a space keeps the room you're reading open if you're still a member.
- Press Back once to leave a thread, even if you selected it twice. Threads in unnamed rooms show the room address.
- Dirac reports each change it couldn't save, including a new order for your accounts.

### Calls

- On a phone, you can see and end the call from its chat.
- Tapping the open voice room on a phone takes you back to it. Tap Join to enter the call.
- If you mute your microphone while connecting, it stays muted through retries.
- If you turn off the camera and then the sound, the sound stays off.
- Retrying a direct call rings the other person again. You'll also hear a callback while the error is on screen.
- You can see when a call fails, drops or is already open in another window, even outside the room.
- Dirac shows when it's checking for calling support and where to enable calls if they're off.
- A browser tab with an active call waits until you hang up to apply an update from another tab.

### Pictures and files

- Large uploads keep going on slow connections and can ride out brief interruptions. If one restarts, so does its progress.
- Pictures, emoji and stickers have more time to load, as do large files and videos on Android.
- Dirac shrinks emoji, stickers and profile pictures before upload when it can preserve their quality.
- The old room or profile picture stays until the new one loads. Large animated avatars can display as still pictures.
- On a Mac, pinch on the trackpad to zoom smoothly around the pointer in the picture viewer.
- With reduced motion, GIFs in encrypted rooms stay still until you hover over them or open the viewer.
- If a text file or PDF won't open, the reason appears below the button. Press Enter to retry.
- The first time you save a file, the dialog opens in Downloads. After that it remembers the last folder you used.

### Signing in and verification

- When adding an account, you can cancel or switch servers even during QR sign-in or single sign-on.
- You can take longer to finish single sign-on and use Back and Forward along the way.
- Dirac shows when single sign-on starts and explains if it can't proceed.
- The sign-in page identifies your server and lets you know when a connection is unencrypted.
- If you leave the sign-in page, Dirac can still open the account when sign-in finishes.
- Retry a server lookup or registration, or reopen a sign-in step you need to finish on another page.
- Registration and password reset tell you when the passwords don't match.
- Phone keyboards no longer capitalize usernames or codes automatically. You can paste a code with spaces around it.
- If QR sign-in fails on the scanning device, both devices tell you.
- Verification retries after a brief interruption. Other requests can wait until you finish verifying your own device.
- Message backup and delivery to new devices work more reliably on a poor connection.

### Screen readers and the keyboard

- Press the Menu key or Shift+F10 to open the focused message's menu.
- Escape closes member search and returns to its button without marking the room as read.
- After you leave a room or remove a member, keyboard focus moves to the next item when there is one.
- "Back to the room" returns the keyboard to the message box.
- Screen readers announce member status, typing and list controls. Profiles and room topics open as named dialogs.
- Screen readers announce a spoiler and its description, then read the contents when you open it.
- More sign-in steps work with the keyboard. After an error, the form keeps focus and screen readers announce the problem.

### Desktop and web

- Desktop updates show what's new in the window or tab you used. Checking from the tray can open a small window of its own.
- Browser tabs connected to the desktop app resume after an update with your drafts intact. A hidden app window stays hidden.
- If the main window stops responding, you can still approve an update.
- New desktop dialogs ask about running in the background or quitting while a message is in progress.
- On desktops without a tray, Dirac explains on first close that quitting stops notifications.
- On a Mac, desktop settings refer to the menu bar instead of the tray.
- You can keep typing in an open web app tab while another tab updates.
- If saving a picture from a website fails in a tab connected to the desktop app, you can open it from the error notice.
- The web app can start in browsers that block site data.
- If you host the web app, use the updated sample configuration files.

### Everything else

- With hundreds of rooms, the desktop and Android apps use less power while idle.
- Rotate a tablet or resize the window without losing your place or your draft.
- Buttons and menu rows in panels that slide up on phones keep a consistent height.
- On Windows and macOS, scroll bars are thinner and disappear when everything fits.
- If some saved settings are damaged, Dirac starts with the ones it can read.

## [v2.0.0-alpha.20] - 2026-12-23

### Messages and pictures

- On macOS, the message box no longer stops taking keys after a quotation mark, two hyphens or three dots, which the system replaces by typographic ones as you type.
- What you select in the message box is what the next key acts on, however fast you press it. Ctrl+A and the right arrow followed by a letter could replace all you had written.
- Keys that a text expander, a password manager or a similar tool types into the message box arrive in order and in the right place. A selection it made could be missed, and Delete then took one letter instead of the line.
- With the caret on an emoji, a mention or a command in the message box, as after one press of the left arrow behind it, what you type, paste or dictate is written beside it. It was dropped, and so was the first of several pasted lines.
- What you dictate, or write with an input method, right after you select something in the message box replaces the selection. In Firefox, the message box could disappear with the text when the selection held an emoji.
- The message box no longer blinks when you open a room for the first time. Its buttons were off, and the one for polls missing, until what you may do in the room was known.

## [v2.0.0-alpha.19] - 2026-12-23

### Recent mentions and pinned messages

- Recent mentions and pinned messages open beside the room, where the members and the search results are, instead of over the messages. The list stays while you go from one message to the next, and the one you opened is marked. The buttons above the room open and close it, and open search results come back as they were.
- On a phone and in a narrow window, both are pages of their own. Back leads from a message to the list, at the same place.
- Press anywhere on a mention or a pinned message to go to it. Links, pictures and files in it keep their own click, and the arrow keys and Enter work too.
- A mention that comes while the list is open waits behind "1 new" at the top, so nothing moves while you read. Mentions you have not read have a red dot.
- "Also messages with my name" adds messages that say your name without mentioning you, with the name marked.
- "Search further back" looks through up to 2,500 older messages until it finds a mention, and you can stop it. The list says how far back it looked.
- A message you pin or unpin shows so at once, also while your homeserver is slow or busy. If it refuses to unpin one, the message is back in the list, which says why and lets you try again.

### Messages and pictures

- A message you send no longer changes its place for a moment when others write in the room at the same time.
- In the app on macOS and in Safari, scrolling up through a room keeps its place when older messages join above. The view could jump past a whole page of messages, or stop short.
- A vote in a poll that could not be sent says so, with the reason, above the message box. Your choice stays on the poll as not counted yet, and you can send it again. Nothing showed that it was lost.
- A poll that could not be ended says why, and asks again. The question closed as if the poll had ended.
- A reaction or a pin that failed says why, and whether it was not given or not taken back.
- A link or a quote that leads to a message that is gone says so, instead of only showing the newest messages.
- A thread that cannot be opened says why while Dirac tries again.
- A message's text or link that could not be copied says so.
- A picture or file whose message names no address says that it cannot be downloaded. The button did nothing.
- A picture, video or sticker whose message gives a size that makes no sense is shown in a square. Some had no height at all and could not be seen.
- When your system is set to reduce motion, GIFs and short videos in messages no longer start by themselves. A GIF moves in the picture viewer, and a video when you press Watch.
- The Download button of a file whose size is not known no longer says "0KB".
- An audio message that cannot be loaded or played says so and offers Retry. Its Play button did nothing.
- In the picture viewer, an enlarged picture moves exactly as far as your pointer or finger. It moved further the more it was enlarged, and stuck to the pointer after a right click.
- In the picture viewer, a picture you zoom with two fingers follows them at once and stays under them. On an iPhone or iPad it trembled between two sizes. So did one zoomed quickly with a wheel or touchpad on a Mac, an iPhone or an iPad. It also no longer lags behind one finger or the mouse.
- In the picture viewer, the next picture is shown whole and in the middle, instead of with the zoom and place of the one before.
- In the picture viewer, zooming with a touchpad goes step by step instead of jumping to the end, and the zoom reaches 500% and comes back to exactly 100%.
- In the picture viewer, a picture whose file is broken says that it could not be loaded, instead of showing an empty frame.
- The details beside a picture in the viewer no longer say "Copied" when the browser refused to copy.
- With automatic media loading off, the strip below a picture in the viewer names the other pictures of the room until you open them. It loaded them all.
- The preview of a link to a video, on YouTube and elsewhere, has its full width at once. It grew when its picture arrived and moved the messages around it.
- The pages of a PDF are sharp on phones and other fine screens, and very large pages no longer stay empty on some devices or take all memory.
- A PDF that needs a password says so. It only said that it failed to load.
- A page of a PDF that is damaged says so. The page before it stayed on the screen under the new number.
- "Jump To Page" in a PDF without a number leaves the page as it is. It left an empty page "NaN".
- A video whose file is broken says so and offers Retry, instead of an empty player.
- An audio message or video you start pauses the one you were listening to. Both went on at once.
- The slider of an audio message can be moved before you press Play, and the message starts there. It follows your finger at once while it plays.
- A recorded audio message keeps the length its message gives, and its slider moves, also where the browser cannot tell how long the file is.
- In a private window of Safari, files are sent, and so is every message written after one. Before, a file there held back itself and all that followed. What still waits when the page is loaded again goes out then, the file too.
- In a private window of Safari, images can be added to an emoji or sticker pack. Their upload never came to an end.
- When you go from one text file to another, or a message with code changes, the last lines always get their numbers and colors. Now and then they did not, and Dirac kept the processor busy until you left.
- Notifications no longer give away what a message hides as a spoiler: the hidden part reads "Spoiler".
- Pinning a message no longer marks newer messages in the room as read. A pin that Dirac had to send again at its next start could hide that something new had come.

### Writing messages

- What you type right after you click the message field is no longer lost while the room is still loading. Now and then the field took no letters until you clicked it again, or a selection or a moved cursor in it jumped back, mostly in Firefox, in Safari and in the iPad and iPhone app.
- In Safari, the message box takes the cursor back after you pick an emoji. Now and then it did not.
- In every browser, picking an emoji or choosing Reply puts the cursor into the message box. Rarely it did not, and you had to click the box before you could write.
- In a browser, what you are writing in the open room is still there after you load the page again or close it. Only what waited in other rooms was.

### Rooms and search

- The filters of a message search list people by picture and name, those who wrote, were mentioned or reacted lately first, and find them by name as well as by user ID. Nobody moves in the list while you choose.
- Rooms, sites, kinds of messages, reactions and dates of a message search are chosen in the same box as people. It opens beside the menu instead of over it, ticks what is chosen, and works with the arrow keys. Choose as many as you like: the search starts once the box closes.
- The filters that are on show the picture of the person or room, or the emoji, and stand beside the filter they belong to.
- "All filters…" in the menu of the search bar closes the menu.
- In Safari, in the Mac app and on an iPad, a room, pin or space can be dragged again right after one was let go outside its list. That next drag did nothing.
- In a space's lobby, the first spaces and rooms on the screen can always be dragged to another place. They often stayed where they were, in Safari almost always.
- On a slow device, what you open from a menu stays open. It could close again at once, as if nothing had happened.

### Phones and tablets

- On an iPad or iPhone, a flick through a room's history runs on to its end, back and forward. When older or newer messages were added on the way, the view jumped away, at times past hundreds of messages at once.
- On Android, new messages are there when you open Dirac. After notifications, Dirac fetches what is new for a few seconds in the background, also from muted rooms, so it opens on the latest messages and shows them without a connection too. It does so at most once a minute for each account and never holds up a notification. Nobody sees you as online for it.

### Screen readers and the keyboard

- Screen readers are told more: which room, space or choice is the open one, whether a section, menu or toolbar is open and whether a button is busy, what sets two buttons for one person or file apart, how many unread messages, mentions or invites a room, space or account has, and, once each, that a message failed to send, a download or a call failed, something went wrong in a dialog, the connection was lost or a search has results.
- With the keyboard, pictures in messages and "Read more" in link previews open with Enter, and closing a menu with Escape goes back to where you were instead of to the top of the window.

### When your homeserver is slow or refuses requests

- The order and folders of your spaces, and the rooms you pin in your lists, are no longer lost when your homeserver refuses requests or cannot be reached and you close Dirac. What you move or pin there shows at once, and it is added to what you changed on another device meanwhile instead of replacing it.
- When Dirac starts, your spaces stand in your own order from the first moment. They could show in another order for a blink.
- A room marked as unread that you read while your homeserver was slow or away stays read when you start Dirac again. Its dot could come back for a moment, or for as long as there was no connection.

### Everything else

- Verifying a device or a person by emoji no longer stops at "Getting ready to compare..." when both sides choose emoji at the same moment. It ended after a minute with "It took too long."
- The questions Dirac asks by itself, such as whether to verify a new device, wait until you stop typing. They took the letters you were typing. When another device asks to be verified while you write, what you type still goes into your message.

### Attaching files

- When you attach several files and one of them is a folder or can no longer be read, the others are attached, and Dirac says which one is not. Before, none was, and nothing was said.
- Files you paste or drop into a room that is still loading are attached once it is there. They were lost.
- A message you send right after choosing a large picture goes out with it. The words could go alone, and the picture stayed behind.
- The closed list of files above the message box no longer says "0%" beside a turning circle, as if your files were being uploaded. They are once you send them.
- When a file is too large to be sent and the list of files is closed, sending opens it, so that you see why nothing goes out.
- A file exactly as large as your homeserver allows can be sent.
- When you reply with files and a command that writes, such as `/me` or `/shrug`, only the words are the reply. The files were a second reply to the same message.
- The browser asks before it closes Dirac or loads it again while files wait to be sent. They were lost without a word.
- When you cancel a message that is still being prepared, or remove one that failed, its files come back to the message box with its words and its reply, unless you have begun another message there. The files had to be chosen again.
- When you send many pictures at once, each goes out as soon as it is ready. None did before all of them were, and Dirac hardly answered meanwhile.
- Sending a picture that is much taller than it is wide, such as a long strip, no longer freezes Dirac, and every other picture is ready to be sent sooner.
- Dirac no longer holds on to every video you sent until you close it.
- Why a message could not be sent can be read to its end. A long reason ran out of its card, and on a narrow phone so did the button that cancels the message.
- The browser no longer opens a file that you drop beside the room, on the list of rooms for example.

### On a bad network

- On a network that comes and goes, such as a plane's or a train's Wi-Fi, Dirac notices sooner that it is back while you look at the app. What you wrote meanwhile goes out right after messages come in again, where it could wait up to a minute longer.
- The Wi-Fi of a plane or a hotel answers everything with its sign-in page until you signed in there. Dirac no longer takes that page for your homeserver's answer: no message, reaction or deletion is given up for it, and no picture is replaced by it. If the homeserver's certificate is refused on such a Wi-Fi, Dirac says that its sign-in page may be why.
- A picture that cannot load without a connection says so and loads by itself once there is one, instead of asking you to press Retry.

## [v2.0.0-alpha.18] - 2026-12-23

### Phones and tablets

- On an iPad or iPhone, the message field stands above the keyboard, and the page no longer jumps with every key you type. With a keyboard attached to an iPad, Dirac keeps its full height, and the message field stands above the system's bar.
- On an iPad or iPhone, a long message, the suggestions while you type and the search stay above the keyboard instead of reaching behind it.
- On a phone or tablet, what you choose in a sheet from the bottom stays when it changes the page behind it: a date or the order of a message search was lost as the sheet closed. After it, one press of Back is enough again.
- On a phone, the filter "In rooms" of a message search lists your rooms. It could stay empty.
- On the page of a message search, you can choose several people, sites or kinds of messages one after the other. The list closed after the first.

### Messages and pictures

- Videos you send no longer get a black preview because their first picture was not ready yet, and very wide or narrow videos get a preview too.
- In a room you may not write in, a message no longer offers Reply and Reply in Thread, which did nothing there.
- The emoji picker no longer runs out of the window the first time you open it.
- A link to a room that you undo and redo in the message box still says which servers can find the room.
- The line of an event Dirac has no words for says "sent an" before a vowel.
- An audio message no longer shows "0:60", or "NaN:NaN" when its length is unknown, and sizes just below a megabyte or gigabyte are written as one.
- Messages dated far beyond any calendar no longer have a date line between each two of them.
- Where the browser refuses Dirac the clipboard, or a page has none, copied text keeps its line breaks and its full length, and the focus stays where it was.
- Bold text from some other apps and bridges is as bold as Dirac's own. It could hardly be told from normal text.
- Lines that start with `-` make a bulleted list. They went out as a numbered one.
- A numbered list you type goes on after 9, and keeps its numbers when you edit it.
- Editing a message keeps what another app wrote a spoiler is about.
- A room you open without a connection gets its New Messages line once you are back online, also when you looked at it for more than a few seconds before.
- Videos you send (MP4, MOV, WebM and MKV) no longer say where they were taken; picture and sound stay as they are. The same goes for the video inside a motion photo, for GIFs, and for the city and country in the caption of a photo. A track in which an action camera or a drone recorded its position is left out.

### Dialogs

- A dialog now takes the keyboard as soon as it opens: you can type in its field right away, for example a reason after you choose Delete. Before, what you typed went to the message box behind it, and Enter sent it to the room. When the dialog closes, you go on writing where you were.
- In a dialog that deletes, leaves, signs out or does something else that cannot be undone, no answer is preselected, so a key pressed by habit does nothing.
- When a dialog opens by itself while you write, such as a request to verify a device, no key you type answers it. When it closes, you go on writing where you were, also on phones and tablets.
- Escape closes every dialog. In a field you have typed in, the first Escape leaves the field and keeps your text; the next one closes the dialog.

### Rooms and search

- A pinned room dragged to another place stays there when you let go. Before, it could vanish from the list, and its new place was not saved, until you moved the mouse again. Let go outside the list, it returns to where it was. A space dragged a long way in a lobby no longer keeps all rooms folded after you let go.
- Invite Member at the beginning of a room is disabled when you may not invite, as in the room's menu.
- In the room switcher (Ctrl+K), pressing the up arrow before anything is listed no longer leaves the results without a chosen room.
- Typing only spaces in the member filter or the emoji search shows the whole list instead of nothing.
- Names with the Turkish letters İ and ı are found with a plain i, and the other way round.
- A name made of nothing but accents can no longer make a search stall.
- A date that does not exist, such as February 31, is refused in the search filters instead of being taken for another day.
- A flag, a family or a letter with an accent in front of a name is shown whole in an avatar without a picture, and spaces before a name no longer leave it blank.
- Block All in the spam invites also blocks senders with a space in their user ID.
- Commands that take server names, such as `/kick` and `/ban`, also take `localhost` and IP addresses.
- A message search in one room suggests the people, sites and reactions of that room, no longer those of the whole space.
- In rooms whose permissions do not spell out the level of ordinary members, they are called Member and stand in one group. Each stood alone as "Team 0". Levels a room leaves at their usual value can now be chosen on the permissions page and in a profile.
- With hidden events shown, the lines about changed roles and permissions in a room use the room's own names for its levels, and the same usual names as the member list, such as Muted.
- With hidden events shown, a room's line about changed permissions names only what really changed. Permissions that were only written down at their usual level showed as changes, such as from Member to Moderator.

### Everything else

- A page lists every library, font and sound Dirac includes, with its license: open `/licenses.html` on the web client or your Dirac server. You can filter it by name.
- With Dirac open in several tabs or windows, one no longer undoes what another stored while it did not show it, such as a section closed in a space's lobby or a folder opened on the rail.
- When the browser loses what it stored for Dirac while a tab is open, the people and rooms whose media you hide and your room notification settings are no longer emptied in your account, and so on all your devices.
- When a homeserver asks you to wait before you create another chat, room or space, Dirac says for how many seconds instead of "0 minutes".
- In the developer tools, the cursor goes to the mistake in the JSON in every browser.
- Lists in Developer Tools stay on screen when reading them again fails. The error shows beside them instead of in their place.
- A reason after `-r` in `/kick`, `/ban` and other commands may hold words that start with a hyphen. It was cut off there.
- `/delete` says how many messages could not be deleted, and why.
- Commands such as `/invite`, `/kick`, `/join` and `/delete` say what they cannot use or what is missing, instead of doing nothing.
- Screen readers find the headings in a message.
- `/kick` and `/ban` with the name of your own server leave you out.
- `/delete` deletes only what people sent, such as messages, stickers, polls and reactions. The name, topic and permissions they set for the room stay, unless you name their type with `-t`.
- Calls work through a Dirac server and in the desktop app's browser tabs also where a homeserver's call server is under a path of its address, such as `example.org/livekit/sfu`.

### Writing messages

- Backspace at the start of a line in a list, a quote or a code block, and of a line right after one or after a heading, joins it to the line above. It deleted the words of that line.
- Backspace right after an emoji or a mention deletes it in headings, lists and quotes too, instead of ending the heading, the list or the quote.
- Taking a suggestion for a person, a room, an emoji or a command no longer deletes an emoji or a mention that stands right before the word you typed.
- When you write a new message, Escape ends formatting and leaves a list, a quote, a code block or a heading, as the Exit button says, before it drops a reply. When you edit a message, Escape closes open suggestions first, and otherwise cancels the edit at once, as before.

### Emoji board and finding a room

- Dirac no longer freezes when you find a room, or choose rooms to add to a space, and type a space before, after or twice between words, such as `# n`.
- While you search in the emoji board, the buttons at its side go to the right group.
- Choosing another tab of the emoji board right after typing no longer shows "No Results found" over an empty search field.
- Finding a room no longer says "No Rooms Yet" for a moment while it is still searching.
- Closing the emoji board no longer holds up Dirac for seconds when you have thousands of custom emoji.
- The emoji board stays where you scrolled to when an emoji pack changes. It jumped back to the top.
- With more than a thousand custom emoji that match, a search in the emoji board finds the ordinary emoji as well.
- Screen readers are told which tab of the emoji board is chosen.

### When your homeserver is slow or refuses requests

- When your homeserver refuses requests or cannot be reached and you close Dirac, what you read and the messages you pinned or unpinned are no longer lost. The next start shows the rooms read and the pins in place, and finishes them once your homeserver answers. A pin your homeserver refuses for good is dropped, and Dirac tells you.

### Encryption

- On Android, Set Up Recovery no longer stops at "Could not check this device's verification." after a first login, which lasted until the app was closed.

## [v2.0.0-alpha.17] - 2026-12-22

### Code

- Code shows with its colors from the first moment you see it, however long it is, in messages and in opened files, also on phones and in rooms with many code blocks. Long code blocks have their colors again.
- More languages have colors, among them Vue, Svelte, Astro, Prisma, Thrift, Starlark, Blade and Typst, and all are found by the short names people write, such as `jsonc`, `console`, `ps1`, `bat`, `c++`, `golang`, `proto`, `tf` or `psql`.
- Many more kinds of text files open in Dirac, among them `.toml`, `.yml`, `.patch`, `.ps1`, `.vue` and files without an ending such as `Dockerfile`, each with the colors of its language.
- Code sent without a language has colors when it is plainly JSON, a diff, a web page or a script that starts with `#!`.
- A code block names its language in full (`TypeScript` for `ts`), and a folded one says how many lines it has. Screen readers are told whether it is folded.
- Tabs in code blocks are four characters wide instead of eight, so that more of the code fits on a phone.
- Opened text files have line numbers, which are not copied with the text, and the Copy All button says when it has copied.

### Phones and tablets

- On a phone and in a narrow window, you see the people in a call again. They were hidden behind the page.
- On a phone and in a narrow window, Create Space and the page of a space you have not joined yet open in front, with your rooms behind them. They opened behind an empty list that could not be closed.
- On a tablet with a mouse or trackpad, a right click opens a menu beside the pointer instead of a sheet at the bottom, buttons and messages react to the pointer as on a computer, and text in a message can be selected by dragging over it.
- On a laptop or tablet with a touch screen, nothing stays highlighted after a tap as if a mouse were still on it.
- In Safari on an iPad or iPhone, a long press on a room or a space opens its menu, as on Android, instead of Safari's preview of a link. An iPad gets the menus and dialogs made for touch, and nothing of Dirac is under the bar at the bottom of the screen.
- With a keyboard on a tablet, Escape closes the emoji board, and on an iPad shortcuts are named with ⌘.
- On a tablet, a menu or dialog that opens from the bottom no longer stretches across the whole screen: it stands in the middle, with each entry's text and icon close together. Phones stay as they are.
- The emoji board keeps its height after you turn a phone or tablet.
- The small buttons of the room list, the member list and reactions are easier to hit with a finger.

### Messages and pictures

- What you type right after choosing another room no longer lands in the room you left, or gets sent there. It waits in the message field of the room you chose, and Enter sends nothing until that room is open.
- Pictures you set for yourself, a room or a pack no longer keep the place they were taken. In messages, Dirac now also removes it from AVIF and TIFF pictures and from pictures sent as a file, and where a drone or an editing program wrote it.
- Enter compresses the picture when Dirac asks whether to, and brings you back to the message field: paste, Enter, Enter sends it.
- Long messages with your name or one of your keywords in them show faster.
- Long messages with many marked words show faster. The first 500 places of a message are marked.
- Pictures within the text of a message follow Media Auto Load as well: with it off, their description shows, and loads them when pressed.
- Very large pictures from others are offered as a download instead of being opened: over 128 megapixels, or over 64 for HEIC. HEIC pictures are opened one at a time, and one that takes longer than half a minute is given up.
- Loading the extra details of a picture in the viewer is faster and more reliable. Up to 8 MB of text is read.
- The first five links of a message have a preview.
- File names show and are saved without invisible characters that change the order they are read in, so the ending you read is the one the file has.
- Avatars and the icons of power levels come from your homeserver only. One that names another website shows as initials, or not at all.
- A message with a picture that has no address shows its text instead of an error.
- A link in a message that names no website or mail address, only a place such as `/settings`, is no longer a link. It led into Dirac itself.
- A message whose formatting cannot be read shows its plain text instead of nothing.
- Editing a message keeps the indentation of a code block's first line, and the numbers of a list.

### Everything else

- Screen readers now say what a button does when it shows only an icon or a picture, such as Close, Back, Delete, the microphone, sound and camera buttons of a call, the groups of the emoji board, the formatting toolbar and the pictures beside messages. They also say the names of switches, checkboxes, fields and drop-downs, in the settings and elsewhere, and in the settings the explanation beside them.
- Where Dirac cannot read all of a sidebar arrangement stored by another app, it uses what it can.
- Where Dirac cannot read a room's own names for its power levels, it uses the usual ones.
- Settings > About says where what you see comes from: "Messages, rooms and profiles come from the Matrix homeservers you connect to. They are run by others, and their rules apply."
- On Linux, Open in Browser works only for the user of the computer who runs Dirac.
- On a Dirac server, someone else's wrong tries at the sign-in secret no longer keep you from signing in.
- On a Mac with several users, each of them can have Dirac open at the same time.
- `/acl` works in a room that has no server rules yet. Before, homeservers refused it, as it left no server allowed. It now changes only what you name, and says why when a change would let no server in or would shut out your own.
- `/kick` and `/ban` say so, and for whom, when the homeserver refuses them. Before, nothing was said.

## [v2.0.0-alpha.16] - 2026-12-22

### Security

- This release closes security gaps in how Dirac verifies devices and people, in how it keeps a new encrypted chat encrypted, and in who can read earlier messages after a verification request, most of them found in the Matrix library Dirac is built on. They needed a dishonest homeserver or a dishonest contact. Please update on all your devices. Most people need to do nothing more. If you have a reason to doubt your homeserver, look through Settings > Devices, sign out any device you do not know, and verify your own again: with your Recovery Key at hand, sign out and back in on each.
- A Dirac server is stricter about what it passes on during calls, and so are the desktop app's browser tabs. If you run a Dirac server, please update it.
- Calls run only inside Dirac: the page Dirac shows a call with no longer opens by itself in a browser tab.
- SVG pictures from others are now offered as files to download and no longer drawn, in messages, stickers, custom emoji and avatars. One sent with a small preview of itself still shows that.

### Fewer requests to your homeserver

- Dirac sends your homeserver far fewer requests, which helps small homeservers and your battery. Starting Dirac, opening rooms, writing messages, reading and leaving Dirac open in the background all take fewer than before. New messages arrive as fast as they did.
- Opening a room with many threads no longer sends dozens of requests at once to look for edits of the threads' messages.
- Dirac asks for a room's member list, threads and emoji once instead of each time you come back to the room, and about your key backup once at a start instead of about a dozen times.
- While your homeserver refuses requests or cannot be reached, Dirac waits as long as it asks and tries less often, but at once when you come back to Dirac, send something, or your network returns.
- To save requests, others see that you are typing only once you have typed for a second and a half, emoji you used show up on your other devices after about 20 seconds, and in long member lists it can take a few minutes longer until you see that someone came or went.

### When your homeserver is slow or refuses requests

- Dirac is back sooner: a first sync that failed is tried again after at most two minutes instead of ten, and at once when your network returns. A long pause asked for by a server in front of your homeserver no longer stops all of Dirac, and a limit on one of your accounts no longer holds back another.
- Dirac says when your homeserver does not answer while an account is opened, and when messages stop coming although it still answers some requests. The desktop and Android apps notice much sooner that the internet is gone or back.
- On Continuwuity homeservers, a start is no longer taken for half a minute of trouble with the homeserver.
- Downloads, uploads, Jump to Date, Recent Mentions and verification requests no longer fail because your homeserver refused or failed once.

### Sending

- A message, edit or file that could not be sent for seven days is no longer deleted when Dirac starts. It stays in its chat as not sent, with Retry.
- An edit is tried again by itself while your homeserver is busy, says under the message when it was refused, and is no longer lost when the connection drops right after its message went out.
- A reaction, deletion or vote that keeps failing no longer holds back the messages after it. Dirac tries it for seven days and tells you, under its message where it can, when it was not sent.
- A message that waits behind another says what it waits for, one that was blocked for good says that it failed, and a file Dirac said it could not send is no longer sent later all the same.
- Others see you typing for as long as you type, also when your homeserver is slow, and no longer after you have stopped.

### Encryption

- A message or file sent just after Dirac comes back from the background, a sleep or a lost connection cannot be read by someone who was removed from the room meanwhile, and does not go unencrypted when encryption was turned on in the meantime. It may wait a moment for that.
- A failed or refused request for encryption keys no longer holds up a room for a long time, neither for the messages you send nor for those you read.
- "Set Up Recovery" appears at once again after you signed in to a new account.
- When a scanned code cannot verify a device because the one scanning it is not verified itself, Dirac says so and what to do instead.

### Calls

- Whoever joins a room and then its call is heard and seen within seconds. Before, they could stay silent and black for the whole call, as could everyone when Dirac had not loaded the room's member list yet.
- People in a call go on hearing each other while your homeserver refuses requests, and Dirac keeps trying to connect those who are new to it.
- Someone who leaves a room, or is removed or banned, is out of its call at once and gets no further keys of the call, also when Dirac missed the moment.

### Unread counts and reading

- On Synapse homeservers, unread counts and mentions are right after Dirac was closed or offline, without opening the rooms: also in threads and encrypted rooms, and for all but the oldest when more than a hundred messages came in.
- New messages, mentions and replies show their badge at once again, what you read on another device clears as fast, and a room you have read no longer flickers between read and unread while your homeserver is slow.
- A chat you mark as unread stays marked, also when you do it on another device while this one is still telling your homeserver about an earlier read.
- "Mark as Read" never marks what arrived after you chose it, never moves your read position back, and reports a room it could not mark. Seeing a room's newest message no longer marks replies in threads as read that Dirac has not loaded.
- "Mark as Read" in the inbox always clears the room's messages there. After several messages at once, one could stay in the list although it was read.
- An encrypted message that cannot be read yet counts in its room's badge on every homeserver, and on Tuwunel a mention in a thread that Dirac has not loaded stays shown until you read it.

### Members, names and presence

- Joins, leaves and changed names and pictures show at once everywhere on every homeserver, and the member list no longer misses people or shows only a loading sign after Dirac was offline.
- You show as online the moment you come back, also while Dirac is open and unused on another device, and no longer as offline after you create or join your first room. On Continuwuity, you can turn idle up to five minutes later than before if you are signed in on more than one device.
- Someone who loses their connection for a moment no longer stands under "Offline" long after they are back, and after an absence a member list shows within a few minutes who is online now.
- A status message you set in another app is no longer replaced by an older one.

### Everything else

- Copying several messages at once gives a clean chat log: the sender and time above their messages and one line for each line of text, without reactions, buttons and empty lines.
- The message a reply answers shows again when you come back to a room, instead of a gray bar. Replies in a long thread are found however far back they are.
- Recent Mentions scans until a mention is found or you stop it, and goes on from where it was. It goes by the name you use in each room.
- Messages deleted while Dirac was offline are found also in very busy rooms, and old encrypted messages can be found by the search sooner.
- Pinning messages from two places at once no longer undoes one of the pins.
- An emoji or sticker pack with an entry Dirac cannot read shows its other emoji and stickers, and no longer breaks the emoji board, the emoji suggestions and the pack settings.
- On Android, notifications are no longer held back or left out because your homeserver is busy or one room cannot be read.
- An invite from someone who left the last room you shared moves out of "Known", and a room you were removed from while your homeserver was refusing requests is noticed soon after.
- Escape closes the emoji picker also while it loads.
- Long messages show faster, and a message that quotes an older one further down no longer loses its first words.
- Long code blocks in some languages are shown without colors, so that rooms with them open faster.
- Messages with a very large amount of formatting no longer slow Dirac down, also when it starts.

## [v2.0.0-alpha.15] - 2026-12-21

- Dirac no longer says "Connection Lost!" when your homeserver is only slow, or refuses requests for a while. The banner is for a connection that is really gone. When the homeserver has answered nothing normally for a whole minute, a line says so and that Dirac keeps trying, and it goes away with the first answer. Nothing in the app is held back meanwhile.
- After your homeserver refused requests for a moment, new messages are back within seconds. Before, Dirac could wait up to half a minute before it asked again, and another half a minute until it knew that it was answered.
- Dirac never gives up on a message because of what a server in front of your homeserver answers, or because the homeserver is busy, slow or cannot be reached: it keeps trying until the message is sent or you cancel it. Large files sent from a browser are no longer given up on after five tries either.
- A reaction, a deletion or a vote in a poll that your homeserver refuses for good no longer silently holds back every message you send in that room afterward. Dirac drops it, tells you, and sends the rest.
- Marking a room as read, or pinning a message, no longer fails because your homeserver is busy, refuses requests for a moment or cannot be reached: Dirac keeps trying quietly. "Could not mark the room as read." appears only when trying again would not help.
- Dirac asks less work of a busy homeserver. It asks for at most 100 messages of a room's history at a time, never reads the same room's history twice at once, and after a request that got no answer waits at least as long as that request took before it asks again. Scanning a long history in Recent Mentions can take a little longer, and stops after 10,000 messages; press the button again to go on from there.
- Dirac fetches the full member list of a room by itself at most once an hour. Joins, leaves and name changes still show as they arrive; after a long time offline, the member list of a large room can miss some changes until then or until you open the list.
- When your homeserver refused a request while Dirac started, Dirac no longer goes on asking it for your devices and encryption keys every few minutes for as long as it is open.
- While your key backup is not set up on this device, or your account has no cross-signing identity yet, Dirac asks your homeserver about them less and less often, down to every 10 minutes, instead of every half minute or minute. It still asks at once when something that could change the answer arrives, or when you open your security settings.
- Dirac no longer asks a slow homeserver the same thing again while it may still be working on it. The first sync, which can take a large account's homeserver minutes, is waited for up to four minutes, and any sync that gets no answer is asked again less and less often. Before, the unfinished requests piled up on the homeserver and made it slower still.
- A room's mention badge, unread count and dot no longer flicker on and off while Dirac is still working out whether something in it is unread. They change once the answer is settled, about a second later; what you read here still clears at once.
- The search index fetches your rooms' history more gently. It asks your homeserver for one page at a time, whatever the number of accounts you have there, waits at least two seconds after each, and longer when the homeserver is slow to answer; when it gets no answer, it waits longer each time, up to ten minutes. Filling the index after a new sign-in can take longer on a busy homeserver; search finds what is indexed so far meanwhile.

## [v2.0.0-alpha.14] - 2026-12-21

- Dirac no longer sends your homeserver a kind of request that made it go through all your rooms. It did so about twice a minute on Synapse homeservers to keep you shown as online or idle, and on Synapse and Tuwunel to count unread messages, which could keep a busy homeserver working for long. On Synapse, the unread count of a room with many new messages can now be too low until you open the room.
- Dirac asks your homeserver about other people's presence far less often. Someone who writes, types or reads still shows as online at once. Someone who comes or goes without doing any of that can show it later than before: usually within half a minute and at most after about 5 minutes in an open profile or direct message (before, half a minute), and at most after about 10 minutes for people in view in a member list (before, about 3 minutes in a long list). While you have not touched Dirac for a few minutes nobody is checked, and it catches up when you come back.
- Your own account still shows as online while you use Dirac and as idle while Dirac is open and you do not.

## [v2.0.0-alpha.13] - 2026-12-21

- Recent Mentions no longer says "Failed to Load Mentions" when a message in the room was just deleted and the search index is busy: it keeps what it shows and goes on once the index is ready. Closing the menu, or switching its tab, at the wrong moment no longer leaves the room out of search and Recent Mentions until Dirac is restarted.
- A message that your homeserver is slow to take, or refuses for a moment, no longer shows "Failed to send" while Dirac is still sending it. For the first 45 seconds it only says "Sending…"; after that it also says why it is not sent yet and offers to cancel it. "Failed to send" now appears only when Dirac has given up or needs you, and always says why and what you can do. This goes for files, too.
- You can cancel a message that is still being sent from its menu.
- A message or file is no longer given up on when a busy homeserver refuses the question which versions of Matrix it supports. Dirac tries again, as for any other such refusal.

## [v2.0.0-alpha.12] - 2026-12-21

- When your homeserver refuses requests for a while, as some do when they are busy, Dirac now pauses everything it asks of it for as long as the homeserver asks, or for a little longer each time when it does not say, instead of asking again every few seconds and keeping it busy. Messages you send are still tried every few seconds unless the homeserver asks for a longer wait, and what keeps your encryption keys and messages arriving goes first once the pause is over.
- A message that has not gone out yet because your homeserver is slow or busy now stays "Sending…" while Dirac tries again by itself, and says why in plain words: the homeserver is busy or limiting requests, did not answer within a number of seconds, cannot be reached, or answered with an error. It turns red only when it needs you. Dirac also gives a slow homeserver two minutes to take a message instead of 30 seconds, and the check whether a room is encrypted half a minute instead of 10 seconds.
- Dirac sends fewer requests to your homeserver while it is open. While you use it, the desktop and Android apps wait for new messages in requests of half a minute instead of ten seconds, so they send a third as many; messages arrive as fast as before, and a connection that died is still noticed within about half a minute, and at once when you come back to Dirac. While you type, others are told once and again every quarter of a minute instead of every few seconds. Other people's presence is checked every half minute for an open profile or direct message (before, every 20 seconds) and every minute and a half for people in view (before, every minute), and a member list's presence fills in at one check a second instead of five. The room you have open is checked for a change of your membership every ten minutes instead of every half minute, and again when you come back to Dirac after a while. The list of your rooms is compared with your homeserver's every 20 minutes and after every reconnection instead of every five minutes.
- When your phone was busy or its connection slow, it could still show a notification for a message you were already reading on another device. It now checks with your other devices in time and stays silent.
- Downloading a file no longer fails because your homeserver refused for a moment, as a busy one does: Dirac asks again for up to a minute, in every version of Dirac. In browser tabs of the desktop app and of a Dirac server, such a download ended in the browser's list as "Unknown server error".
- When a file cannot be downloaded in a browser, Dirac now says so and why above the message box, as the apps do. Before, the browser showed an error of its own, or nothing happened. A download that takes long to start shows there too and can be canceled.
- In browser tabs of the desktop app and of a Dirac server, a linked picture whose website does not let other sites fetch it can now be saved, as in the apps. In the web client, which cannot do that, Dirac now says so instead of doing nothing.
- In browser tabs of the desktop app and of a Dirac server, a file can be downloaded again when another message with the same file was deleted.
- The picture of a person or room is now saved with its type's file name ending. For someone without a display name it could be missing, and in browser tabs of the desktop app and of a Dirac server it was `.bin`.
- Screen readers now name the download button of videos and sounds.

## [v2.0.0-alpha.11] - 2026-12-20

- When your homeserver was slow, a room that Dirac had not loaded yet could show its first messages in the middle of its newest ones, with the messages in between missing, and a link to one of those messages could leave you at the wrong place or not go anywhere. A room's messages now always load in order.
- Messages in Home's Notifications no longer disappear while you scroll through the list when Dirac cannot yet tell whether you have read them, or when the list is fetched again after new notifications arrive.
- Jump to Latest takes the old message out of the address after you have scrolled from a linked message down to the newest ones.
- A message in Recent Mentions no longer stays blank when the search index was busy for a moment while Dirac read it.
- With Name Colors from Profile Pictures on, a person's name now has the same color everywhere: in the reply bar above the composer, in reply lines, in pinned messages, Recent Mentions, search results and Home's Notifications, not only in the room's messages.
- After you scrolled back to a room's first messages, or followed a link to one of them, its newest messages no longer sometimes jump ahead of its oldest, so that Jump to Latest showed messages from the start of the room instead of the newest ones.

## [v2.0.0-alpha.10] - 2026-12-19

- A chat you had just marked as unread no longer sometimes stays marked when you mark it as read on a busy device: before, the mark could stay on, on every device, and the chat could briefly show as not marked before it came back.
- When the connection dropped just as Dirac asked for a thread reply's edit, the reply in the room's thread list now shows its edit within seconds of the connection being back, instead of up to a minute later.
- What you type right after opening an edit of a message, for example with the up arrow, now always goes into the edit. Before, on a busy computer, the first letters could land in the message box below instead.
- On Linux, a video or sound in a room no longer sometimes fails to load, or makes the window freeze as it starts. The same goes for a video's preview when you attach it.
- On Windows, macOS and Linux, the note that Dirac is still running in the tray, given the first time you close its window, comes the next time when it could not be shown, for example because Dirac's notifications were turned off. Before, it never came.
- On Linux, if the window's page stops unexpectedly, it loads again by itself, in the room you were in and with your drafts, instead of staying frozen until Dirac is restarted.
- Mark as Read, and reading a room to its end, clear what was read from the room's unread count and dot at once, also while the device is busy, instead of after the room has been counted again.
- Browser tabs of the desktop app now offer what its window does: the Desktop page of Settings, the update button, developer tools and Copy Access Token, signing in through your homeserver's own sign-in page, and the app's version under About. Settings changed in the window or in a tab show in the others at once, and an incoming call rings in the tab you are looking at, otherwise in the window, never in both.
- A choice kept in your account, such as a pinned space, shows in the desktop app's other views and browser tabs as soon as one of them makes it, without waiting for the homeserver to send it back.
- Browser tabs of the desktop app and of a Dirac server tell the sites a page loads from what the app's window tells them, so a site that checks where it is shown works there as in the window. A server's tab still never contacts your homeserver.
- In browser tabs of the desktop app, links to X (Twitter) posts are looked up at FxTwitter by the tab itself, as in the app's window.
- In browser tabs of a Dirac server and of the desktop app, a file whose sending you cancel, or that fails to send, is deleted from the server at once instead of a day later, and a file larger than 8 GiB is refused before any of it is sent.
- A video in a link preview from a site other than YouTube or X is no longer fetched from that site until you press play: until then the preview shows its picture as your homeserver gives it, so a link alone no longer tells the video's site that you have seen the message.
- Videos in link previews play in browser tabs of the desktop app and of a Dirac server as in the app's window: a YouTube link shows its play button and plays in the card, and a page's own video plays in its preview (a server's tab still never contacts your homeserver; YouTube's player loads only once you press play). No preview shows a video player that can never start anymore: a page whose video is a player page of its own, or a file that cannot be loaded, shows its picture instead.
- Pictures in a room show as soon as they are on screen, also when you scroll back to them, and those up to three screens ahead load before you reach them. A large picture is then swapped for a copy the size it is shown at, which takes much less memory, without disappearing in between, and is drawn again, sharp, when the window is made wider, moved to a sharper screen, or zoomed.
- Sign-in, registration, and password reset have a new layout, with the homeserver and sign-in options together and a compact view on phones.
- Pressing the up arrow in an empty composer edits your newest message even while it is still being sent, instead of the one before it, and Edit is in the menu of a message being sent too. The edit shows at once and is sent with the message, or right after it once the message has left, also when the message's send fails and is tried again or Dirac is closed or reloaded before it goes. A reply that you edit before it is sent stays a reply.
- An edit of your message that is still being sent now shows in the room's thread list at once too, and gives way as soon as the message is edited again from another device.
- On homeservers that do not send a message's latest edit with it (such as Tuwunel and Continuwuity), a message reached from a link, a pin or a date now shows its latest edit when Dirac already holds that edit, instead of its first text.
- The Settings and update buttons at the top of the rail are now the same size as the rail's other buttons, and Settings stands level with the header beside it.
- Spaces pinned to the rail are now kept in your account, so they are pinned on every device. Spaces you had already pinned on a device are added to the account's.
- On phones, the drawer of the + at the end of the rail no longer lists Add Account among the things you add to the selected account: those now stand together in a card, and Add Account is a button of its own below it.
- The loading screen has a new layout: the logo, the name and the spinner stand together in the center, and nothing is left at the bottom. The screens that say why Dirac or an account could not start have the same layout.
- On the share screen, choosing another account no longer makes an account's picture disappear and load again.
- On Android, a video about to be sent shows a picture from it in the upload panel, and where a send that failed is listed, instead of a black box.
- A thread whose only mention is from someone whose mentions you blocked no longer shows a red badge after Dirac restarts without a connection.
- A room's unread count no longer stays out of date when a sync was interrupted halfway and the next one did not include that room.
- A room opening at its newest messages shows them sooner, and after Dirac starts, getting rooms ready in the background no longer slows down the list or the room you are opening, also with several accounts.
- A room opened, or open when the page was reloaded, no longer shows only its newest message under gray placeholders until you go to another room and back: its earlier messages load by themselves again.
- When a room's earlier messages cannot be loaded (offline, or the homeserver refuses), the room says so above them with a button to try again, and no longer asks for them over and over: it tries again after a growing pause, as soon as you scroll, or when the connection comes back.
- Right after signing in, a room's unread count and mention badge no longer vanish for a moment while new messages are coming in.
- Dirac uses much less memory on desktop and Android: videos, sounds, PDFs, pictures and files being sent let go of their memory once they are no longer needed, videos and YouTube players off screen load only once you come near them, the app keeps less in its caches, and it gives memory back when it has been in the background for a while or the system runs short of memory.
- The desktop app, the Android app and the web client are smaller downloads, and the web client's first page loads faster.
- Someone who types for a while no longer disappears from the room and the room list after five seconds: they are shown for as long as their homeserver says they are typing, go at once when their message arrives, and in the room stay a moment after they stop so the line does not vanish just before their message. Drop Typing Status keeps them hidden, in the room and in the room list, until they start typing anew, also when you leave the room and come back. People typing at once are listed in the order they started, and no longer change places.
- People you blocked are no longer shown typing, in the room, the member list or the room list.
- While an encrypted chat is open in front of you on one device, your other devices stay silent for what comes in it also when that device first has to look up who sent it. Before, on a slow homeserver, a phone or another computer could alert for someone's first messages there, and for those right after them.
- On desktop and Android, a file whose sending you cancel, or that fails to send, no longer stays in memory until the window is closed or reloaded, and a large file being attached is held in memory once, at its own size, instead of in a buffer that could grow to twice that.
- After someone is blocked from mentioning you, or allowed again, on another device, a notification on Android no longer goes by the old setting, and a mention arrives without the extra few seconds' delay it could take.
- On the sign-in page and in Add Account, changing or clearing the homeserver address now holds Login until the address shown is found, while the form stays usable for typing. Before, pressing Login right after typing a new address could send your username and password to the homeserver shown before.
- In the light theme, the fields of the sign-in pages and Add Account stand out more clearly from the page.
- Choosing another homeserver while signing in, registering, resetting a password or adding an account keeps what you typed in the form instead of emptying it. Your password is still sent only when you press the button, and only to the homeserver shown.

## [v2.0.0-alpha.9] - 2026-12-17

- The rail has no buttons at its bottom any more: Settings sits alone at its top, above your accounts, with the update button under it when the web client has a new version. Find a room is a bar over the room list (Ctrl K, or Cmd K on a Mac, still opens it), and Message Search is in the Home list after Invites, as it is in every space.
- On Android, sharing to Dirac with two or more accounts signed in now starts with your accounts' pictures: choose the account, then the room or DM, and the share opens there in that account. An account that is signed out or not ready is shown as such and can't be chosen.
- The share screen now shows HEIC pictures, also when the sharing app gives them a wrong type, and shows any file it can't draw as an icon with its name instead of a broken image. Shared pictures are now prepared as the ones you attach in a room: a HEIC is sent as a JPEG, and the location saved in a picture is removed. Before, a picture shared from another app was sent with its location.
- Block Mentions, beside Block User in a person's profile and in Settings > Notifications, stops someone from triggering mentions, highlights, @room, or keyword alerts for your account on every device. Their messages still appear and count as ordinary messages; calls and invitations are unchanged.
- In browser tabs of the desktop app and of a Dirac server, links to X (Twitter) posts and profiles show the same card as in the desktop app, with the post's text, pictures and video, instead of the homeserver's preview, which could garble emoji and quotation marks. The tab still connects only to the app or the server, which asks FxTwitter for the post and fetches its pictures and video for it.
- Android and desktop now automatically recover missed replies so a room can finish loading without a restart.
- Dirac asks your homeserver about other people's presence far less often: at most six times a minute for each account, where it asked several times a second, a load a homeserver could take for too much. So someone who goes away or comes back without writing, typing or reading shows the change later: within about twenty seconds in a direct message or an open profile, and after a minute or more in a member list. Someone who writes, types or reads still shows as online at once, and opening a profile asks about that person at once.
- In the desktop app on Windows, macOS and Linux, the update button at the top of the rail also shows when a new version of the app is available, including one you left for later. It names the version, turns into a spinner while the update downloads and installs, and once the update is installed it stays to restart Dirac into it. A click does what the tray menu's update item does.
- On Windows, an update of the desktop app no longer shows any window of the installer. After you choose Install, one small Dirac window shows the download with its progress, then the installation, and Dirac starts again by itself, in front, with your chats as they were. When the update cannot be installed, Dirac starts again as it was and says so. If Windows loses power or restarts in the middle of an update, Dirac still starts after you sign in again, on the version it had or on the new one. You see this from the update that follows this version on.
- With the media pre-fetch on, pictures posted several at a time in rooms you don't have open, or while Dirac was closed or asleep, are now fetched before you open the room too. Before, only the newest message of such a burst was looked at, so some pictures loaded only once the room was opened.
- With the media pre-fetch on, pictures in link previews are fetched ahead of opening a room too, within the same storage and network limits, and only where link previews and automatic media loading are switched on (including your choice for encrypted rooms).
- With the media pre-fetch on, stickers and the picture viewer's thumbnail strip now use the thumbnails already kept on your device instead of fetching them again from the homeserver.
- When someone joined or left a room while Dirac was loading its member list, the member list could keep showing them as invited, or as still in the room, until the next change in the room, and an encrypted message sent meanwhile could leave out a member who had joined, in a room whose history only members see, or still go to one who had left. Dirac now loads the list again in that case.
- After a restart or a delayed sync, Dirac checks for changes to room membership before sharing encryption keys. Someone who left no longer gets a key because an old join arrived late.
- A slow jump to a message or a slow page of history no longer holds up other rooms. A jump stays on the message even in a busy room, and a late answer cannot bring back deleted messages or messages from someone you ignored.
- A verification request that becomes readable while new rooms are arriving can no longer keep those rooms from opening.
- When it takes a while to find the last message you read, the room waits for that spot before placing the New Messages line or marking later messages as read.
- The "Compress this image?" sheet shows a picture it can't draw, such as a very large one, as an icon with its name instead of a broken image.
- A picture your device can't compress, such as a 100-megapixel PNG on a phone, is no longer sent as it is without asking, and "Compress to send" no longer does nothing for it: you are told, and you choose to keep it as it is or remove it. A picture over the server's limit says it can't be sent.
- A large still picture no longer shows "Preparing animated thumbnail…" on its card, and is no longer read whole to find out that it isn't animated.
- On Android, Dirac could now and then freeze as it opened or reloaded its screen: the screen stayed blank, or kept showing what was there before, and nothing answered until the app was closed. Since 2.0.0-alpha.8.

## [v2.0.0-alpha.8] - 2026-12-15

- In the Android and desktop apps, when a screen stays unloaded because the window stopped hearing from the rest of Dirac, a banner says "Dirac stopped responding to this screen." with a Restart button, after about 25 seconds. Restart keeps your drafts and the open room. Copy Diagnostics now works in that state and names what stopped.
- On Android, tapping a picture to open it no longer brings up the keyboard. It happened when a word you were typing was not finished yet (as a swipe keyboard leaves the last word until the next one), and could also happen when the message box still had the focus behind the picture, or when a double tap on a picture answered its message. While a picture, or any other full-screen view, is open on a phone or tablet, nothing behind it can take the keyboard, and closing it does not bring the keyboard up either.
- A room or list that gets an update it cannot take in loads again from the start by itself, instead of stopping where it was until a restart. What is on screen stays meanwhile.
- The media pre-fetch no longer stands still while a picture is loading somewhere in the app. Before, it waited for every picture, avatar or emoji the app was loading, and a single avatar from a homeserver that does not answer could stop it for a minute or more, in an app with many rooms nearly all the time, so pictures were seldom fetched ahead. Thumbnails are now fetched at once, whatever else loads, and whole files go on one at a time while something you just opened loads.
- On a touch screen, holding an account's picture on the rail and letting go without moving it opens its menu, with Mark as Read, again. Since 2.0.0-alpha.5 nothing happened.
- On a phone or tablet with several accounts, holding an account's picture on the rail and letting go offers Reorder Accounts: it lists your accounts in their order, each with a handle that you drag at once to move it, or move with the arrow keys. The rail shows the new order at once. A move made while the one before it is still being saved is no longer lost, and a move that cannot be saved says so beside the list.
- Spaces on the rail can be pinned: Pin, in a space's menu (right-click, or hold it on a phone), keeps that space on the rail under its account's picture while the account is collapsed, so you can collapse an account with many spaces and still reach the ones you use in one tap. Expanded, nothing changes. The collapsed picture's count leaves out what a pinned space already shows. Pins are kept on this device. The entry that takes a subspace off the rail is now called Remove from Sidebar, and the space overview's entries are now Add to Sidebar and Remove from Sidebar.
- A collapsed account also keeps the space that is open and every space with a mention on the rail, beside its pinned ones, and its picture's menu has Mark Everything as Read, which marks every room of that account read, the rooms in its spaces too.
- On a phone, folded or open, the rail has a single + at its end instead of one under each account and Add Account: it offers Create Space, Join with Address, Explore Community and Add Account, and with several accounts it starts with their pictures, the open one chosen, so you pick which account the new space or community is for. Tablets and computers keep a + under each account.
- Delete Account, at the end of Settings > Account, deletes the account on its homeserver for good. Dirac first says what happens, lets you ask for your messages to be erased too, and asks for your password or your homeserver's sign-in if the homeserver wants them. Once the homeserver confirms the deletion, the account is removed from this device, even if the app is closed meanwhile; other accounts stay signed in. If the homeserver refuses, Dirac says so with its reason. If its answer does not come, Dirac says that it does not know whether the account was deleted, wherever it offers to remove the account and also after a restart, and lets you check again or log in again to find out before anything is removed. An account managed by a separate account service is deleted on that service's page, which Dirac opens.
- Signing in and registering say that you agree to Dirac's Terms of Use, with a link to them; Settings > About links to them too.
- Dirac sends your password or a login token to your homeserver only once: never again by itself when an answer is lost, and never on to another server it is redirected to. Once sent, your password no longer stays in the field where Dirac asked for it.
- When part of a screen gets no answer from Dirac for a while, or keeps failing to load, Dirac asks for it again by itself, and when it still has not loaded after most of a minute, a banner says "Part of this screen has not loaded yet." with a Try Again button. The banner stays until that part loads, and it speaks only for the account on screen, never for things that rightly take long, such as the search index. What is already shown stays as it is. Copy Diagnostics names what waited, for how long, and the error it got.
- After Clear Cache, a room or list that was open no longer stays empty when the page did not see the account start again, as in a tab in the background.
- A room's name, message box and details no longer wait for its history to load.
- Logging out or removing an account waits until the account has let go of its files before deleting them. Before, a removal that came while the account was still busy, more often on Windows, could stop with an error and was only finished at the next start.
- Logging out or removing an account deletes the drafts and the messages still waiting to be sent only once the account is really gone. Before, a logout that failed, or a page closed while it was under way, could lose them while the account stayed.
- On Windows, installing an update from the desktop app no longer walks you through the setup wizard: after you choose Install, a small window shows the progress, and Dirac starts again by itself when it is done. Before, you had to click through five pages of the installer.
- On Windows, installing an update now closes Dirac the way quitting does: a sign-in being renewed at that moment is finished and kept, so the update can no longer sign you out, and text you typed just before choosing Install is kept as a draft.
- The choices under Videos in the media pre-fetch settings no longer touch each other, nor does the bar under Network limit.
- Report User, beside Block User in a person's profile, sends a report about them to your homeserver's moderators, with your reason. A homeserver that does not take reports of users yet says so; you can still report one of their messages.
- On Windows, a click on one of Dirac's notifications brings its window to the front, also when the window was open behind another one or when you click the notification in the notification center, which then closes. Before, the room opened behind the other windows while Dirac's taskbar button only flashed, and the notification center stayed open over it. A click on the "Dirac is still running in the tray" notification opens the window too, and one on a notification that Dirac left after it crashed starts it again.
- Custom emoji and stickers that Dirac already keeps on your device are no longer downloaded again when many of them show at once, as in the emoji or sticker picker after a start. Before, on a busy device, many of them were fetched again from the homeserver, which used data and made them appear later.
- Videos in link previews play again in the Android and desktop apps, from posts on X and from other sites: the player is black with the whole video in it, and a tap plays it, also in full screen. Since 2.0.0-alpha.2 the player there showed a white or empty frame with only a corner of the video, and its controls were out of reach. The same fault also took away how the panels that slide up from the bottom on a phone move, and the color picker of a power level; both are back.
- On Windows, when the desktop app could not look for an update because the network was gone, it looks again as soon as the network is back. Before, it waited a quarter of an hour.
- Marking a chat as unread, or taking the mark off, shows in the room list the moment you do it, also on a busy device. Before, it could take half a second or more to show.
- On Windows and Linux, the desktop app's questions and answers about updates ("Update Available", "Dirac is up to date", and why a check failed) stay above Dirac's window, also while another window is in front, and you can go on reading and typing in Dirac while one is open. One that comes by itself does not take the keyboard from what you are typing. Before, on Windows one could open behind other windows, even behind Dirac's own, where you never saw it; on Linux Dirac took no input until you answered.
- An update that the desktop app finds while its window is minimized or in the tray is offered when you bring the window back; meanwhile the tray menu names it as "Install Update…". Choosing that item, or "Check for Updates…", answers at once, in front. The app goes on looking for updates while a question is open, and a newer version found meanwhile takes the place of the one in that question, so you never get two. Before, an open question stopped every further look.
- On Windows and Linux, the desktop app's other questions (whether to keep running in the background when you close the window, whether to quit or restart while a message is still being prepared, and the note that an update was put off) open over Dirac's window and stay above it, and you can go on typing in Dirac while one is open. With the window minimized or in the tray, the question comes alone and in front. Before, on Windows one could open behind Dirac's window, and on Linux Dirac took no input until you answered.
- A video in a link preview, from a post on X (also a quoted post or a GIF) or from another site, shows the post's or page's still picture, under the player's own play button, until you play it. Before, the Android app showed only a black box with the play button, and the other apps the video's first frame. With "Disable Media Auto Load" on, the picture waits for your tap like the video; one that cannot be loaded leaves the player as it was.

## [v2.0.0-alpha.7] - 2026-12-14

- Search matches are readable again: black text on yellow. 2.0.0-alpha.6 showed them in light text on yellow. It also took away the line beside quotes, the font and frame of code, the indentation of lists, the outline of mentions and the size of custom emoji in messages; they are back.
- Sending a message, a reply, a file, a sticker or a poll takes the room or thread to its newest messages, with what you sent in view, also when the room opened at its "New Messages" line or you had scrolled up. Before, the view stayed where it was, so your message and the answers to it arrived out of sight and the room was not marked as read.
- While a room is open in front of you on one device, your other devices stay silent for everything in it. 2.0.0-alpha.6 did that only for messages marked as read, so a reply in a thread, or one that came while you looked at older messages or at the "New Messages" line, still alerted elsewhere. It holds until half an hour after you last touched that device, also while you only read along; before, it was ten minutes. Once you go to another window there, your other devices tell you again. Incoming calls still ring on every device.
- A window left open in front marks what comes as read until nobody has used it for half an hour, instead of ten minutes.
- The search beside a room stays as it is while you write: your words, the results and your place in them. Before, after you opened a result, sending a message, "Jump to Latest", leaving a thread or opening a pinned message in that room closed the search, and opening a thread took its list back to the top.
- The emoji and sticker pickers, the emoji suggestions while you type and the quick reactions always show their pictures, also with "Disable Media Auto Load" on. Before, they showed only names there, and nothing could load them.
- With "Disable Media Auto Load" on, the desktop app shows the custom emoji and stickers in messages and reactions that it already has on your device, also after a restart. Before, it forgot them each time it started.
- A custom emoji or sticker that your homeserver could not deliver for a moment appears as soon as it can. Before, its place stayed empty until you restarted Dirac.
- Deleting a sticker you sent no longer takes its picture out of the sticker picker until the next restart.
- Message notifications on Windows, Linux, macOS and in the browser say what the message says, as on Android, with the sender's name before it in a room. Before, they only said "New inbox notification". "Show Message Content" in Settings > Notifications turns that off; a notification then names only the chat and the sender.
- An encrypted message that cannot be read yet is notified on the desktop and in the browser too, as "Encrypted message", and its text takes that place once it can be read. Before, such a message often came without any notification, even when its key was only a moment late.
- On the desktop and in the browser, the notification of a message goes away when the message is deleted.
- On a phone, the "Connection Lost!" banner stands below the clock and the status icons, in one strip of its color, and the app begins right under it. Before, its text ran through the status bar, and an empty strip followed it.
- Coming back to Dirac on a phone no longer shows "Connection Lost!" for a few seconds while the connection is fine. The banner comes only when the homeserver really does not answer.
- A reply that was deleted while Dirac was away for long goes from the open thread too. Before, it could stay readable there.
- The Threads list goes on past the 30 newest threads: scroll down and the next ones come. A thread that someone just wrote in is always near the top, however old the message it began with; on some homeservers it could be missing.
- The web client is a smaller download and takes less room in the browser.
- On Windows, the browser tab that opens right after you trust Dirac's certificate uses HTTPS. Before, a browser that was already running could open it over HTTP, and only a tab opened later used HTTPS.
- "Check for Updates…" in the menu of the desktop app's tray icon, in Settings > About, and on macOS in the Dirac menu: it always answers, with the new version to install, with "Dirac is up to date", or with why it could not look.
- The desktop app looks for updates while it runs too, every few hours and after the computer slept, not only when it starts. It asks once about each new version. One that you leave for later stays in the tray menu as "Install Update…" until you install it.
- When an update could not be downloaded or installed, the desktop app says so and why. Before, nothing happened.
- Choosing Open in Browser again while Windows still asks you to trust Dirac's certificate no longer asks you twice. Your browser opens once, after your answer.
- On macOS 15 and older, where Safari cannot open Dirac's browser tabs, Dirac now says so when Safari is the default browser, instead of opening a tab that cannot load.
- When Open in Browser in the tray menu cannot open your browser, Dirac's window says why.

## [v2.0.0-alpha.6] - 2026-12-13

- On a touch screen, swipe a message to the left to reply to it, in a room or in a thread: the message follows your finger and a reply icon lights up when letting go will reply. Double tap still replies too.
- Sign in on a new device with a QR code and a device where you are signed in: "Sign In with QR Code" on the sign-in page, and "Link a New Device" in Settings > Devices. Either of the two shows the code and the other scans it. You type a two-digit number, approve the new device on your homeserver's page, and it is signed in and verified, with your encrypted messages: no password, no Recovery Key, no comparing emoji. It is offered where the homeserver supports it (Synapse with the Matrix Authentication Service and its setting for this turned on, or Continuwuity).
- Message notifications in the browser and in the desktop app show the avatar of the direct chat or room. Before, the browser showed it only when it happened to be at hand, and the Linux app never did. One that takes a moment to load is put into the notification once it is there, with the initial in its place until then.
- On Android, a message notification shows its picture wherever the notification is drawn, not only in some when opened out: the other person's avatar in a direct chat, the room's in a room, and each sender's beside their messages. An avatar that is not on the device yet is fetched and put into the notification, and the initial stands in only until then or where there is none. The launcher's menu on Dirac's icon lists your latest chats with it; a room you leave and an account you sign out go from it at once.
- The Mac app shows notifications. macOS asks once whether Dirac may, and they carry the avatar of the direct chat or room. Before, macOS refused every one and Settings said that they were blocked.
- The Windows app shows its own notifications: with Dirac's name and icon and the avatar of the direct chat or room, kept in the notification center until the room is read. A click opens the room in the right account, and Windows' notification settings and "Do not disturb" apply. Before, they came on a card named "tauri.localhost", and only after you had enabled them in Settings again at every start.
- Starting the desktop app again right after you closed it, or after it crashed, always opens it. Before, the Linux app could crash at that moment, and the Windows and Mac apps could end without a window.
- In a browser and in the Linux and Mac apps, a click on a message's notification opens its room at the message, in the right account, instead of the list of notifications.
- An incoming call shows a notification in the Linux and Mac apps too while you are not looking at Dirac. It goes when the call is answered, declined or over.
- A call in a direct chat that you never opened on this device rings, and so does one that comes in the moment a chat becomes a direct chat or you accept its invitation on another device. On some homeservers it did not.
- Calls ring and unread counts stay right also when you hide Dirac, or switch away from its tab, at the very moment something arrives. Before, the hidden app could stand still until you looked at it again, and no call rang.
- An invitation that you accept on another device just as it comes becomes the room here at once. On some homeservers it stayed under Invites for minutes.
- A chat or room that you make or join on another device always shows up here. On some homeservers it could be missing until someone wrote there or you restarted Dirac.
- Direct chats whose invitations you accept in quick succession, or just after another device accepted one, all stay direct chats. Before, some could lose that and end up among the rooms, and calls in them did not ring.
- A message that comes right after you accepted an invitation on another device is notified here as well. On some homeservers it was not.
- A message or call that comes in the first moments after Dirac starts, above all on a slow device, is notified. Before, Dirac could take it for one from before the start and stay silent.
- On Android, Dirac keeps what you did last also when Android ends the app right after it: the room you had open, a setting you changed, and the message you were writing. Before, it could open at an earlier room, and the last changes and an unsent message could be gone.
- A room or direct chat you have open at its newest message is read the moment a message comes, so its red dots go, the other side sees that you read it, and your other devices need not tell you of it. On some homeservers an open chat was read only seconds later, or never: its dots stayed, also after opening it again, and the other side saw no read marker.
- A chat open at its newest message stays there when its height changes as a message comes, above all on a phone that comes back to Dirac with the keyboard open. Before, it could end up a little above the newest message with "Jump to Latest" showing, and nothing that came after was read.
- On a poor connection, a chat is marked read within seconds also when the request for it gets lost on its way. Before, Dirac noticed only after half a minute, and the dots and the other side's read marker waited that long.
- Reading a chat, or Mark as Read, clears its number at once, before the homeserver has answered, also when another of your devices had read further than this one has loaded. So does the dot of a chat marked unread. They come back only if the homeserver refuses the read. On homeservers that keep one unread count for a whole room, such as Continuwuity, that number no longer goes down either while nothing read the room.
- Unread counts are right after Dirac was closed and opened again within a couple of minutes while messages came in. On Synapse, a chat with many new messages could stay at 1, or at the few that had loaded, until you opened it or something else came.
- Messages missing in an open chat keep loading through a bad connection: Dirac asks for them again by itself, at once when the connection is back, and the row in their place goes on saying that they are loading. Only when the homeserver refuses them does the row say that they could not be loaded, with a way to try again. Before, one dropped connection was enough for an error. Older messages that are on your device show meanwhile.
- Messages missing after the newest one of an open chat are asked for again by themselves until they come, also when the homeserver refused or could not be reached. Before, that took a scroll, opening the chat again or the next message.
- An open thread gets every reply that came while Dirac was away for longer than one sync reaches: it loads them by itself, in their place, with nothing on screen moving. While that takes a moment, a row says where messages are missing, and it offers to try again when they cannot be loaded. Before, they could be missing without a sign until you opened the thread again, or for good.
- The number of replies and the latest one below a message that started a thread, and what is unread in the thread, are right again after such a time away, whether or not you open the thread. On homeservers that keep one unread count for a whole room, such as Continuwuity, the thread's unread number still grows as the room loads its missing messages.
- Dirac no longer stands still, with no chat opening and nothing new coming in, when messages arrived at the moment the Threads list, a quoted message or a picture was being loaded.
- The Threads list comes by itself also when the homeserver could not be reached or refused at first, and each thread shows its message and latest reply as last edited. Before, the list could stay incomplete until something new came in the room.
- Unread numbers of a chat and its threads are right when many messages were still coming in as Dirac came back. On Synapse, the number could stay too low until the next message.
- A message that cannot be decrypted yet shows its chat as unread with a number also when everything before it was read. Before, only a dot could show, until something else happened in the chat.
- Mark as Read on a single room says so when the homeserver refuses it, with Retry, instead of doing nothing, and no longer waits for a read of the room that is still on its way. When the homeserver limits requests or fails for a moment, it is tried again by itself for up to fifteen seconds, so the room still ends up read.
- A window left open in front with nobody using it for ten minutes no longer marks what comes as read; it does so as soon as you are back.
- The member list no longer puts people who are there under "Offline". You are never listed as offline in a Dirac you are using, whatever the homeserver says of you; someone who writes, types or reads counts as online at once and for five minutes, or until the homeserver says they went; and only people the homeserver itself calls offline stand under "Offline", with those it says nothing about apart, under "Status unknown". On a homeserver that keeps no presence the list is not split at all, and Settings > General says that presence is turned off there.
- On Android, a message's notification no longer waits for the one before it to be taken down. When the homeserver took long to say what you had read elsewhere, a message that came meanwhile could be told a minute or more late.
- On Android, Copy Diagnostics also says how many notification pushes Android delivered at a lower priority than they were sent with, and when, which can make them late. It holds nothing else of them.
- While you read or write in a room on one device, your other devices stay silent for that room: no sound, no vibration and no notification for a message you are reading, or typing beside, elsewhere. A device waits for that at most a second and a half, and only in a room where you were active on another device in the last ten minutes; anywhere else a notification comes as fast as before. Incoming calls still ring on every device.
- A notification goes away once its message is read on another device, and only that room's: in a browser as soon as it is read, and on a phone with Dirac closed too, as long as Android is awake and the homeserver tells it of the read. A phone that sleeps takes it down when it wakes; with a homeserver that does not tell (Continuwuity), the phone looks for itself about a minute after the message and then less and less often, up to once an hour for a day, so it goes at one of those looks or with the next message. One that came while Dirac was in the background, and that you read on another device meanwhile, goes as soon as you open Dirac again; before, it could stay.
- On Android, the notification of an invitation you have not answered no longer goes away when you read messages on another device.
- On Synapse, an account in use comes back online within seconds after the homeserver lost sight of it (a restart, a computer that slept, a slow or limited answer), where it could stay offline for everyone for five minutes or longer. It stays online while the homeserver fails or limits questions about presence, and another Dirac of the same account that sits idle no longer holds it back.
- On Android, a notification shows within about a second of its message also when the phone had been asleep or changed networks, where it could take 20 seconds and more. The "Checking for new messages" notification no longer appears before it; it shows only when a message takes longer than some seconds to fetch.
- On Android, a notification that says "Encrypted message" because the message could not be read yet gets its text as soon as a later notification, or opening Dirac, brings what is needed to read it. Before, it often kept saying "Encrypted message".
- The notification of someone's first message in an encrypted chat now shows its text. Before, it could say only "New message", because Dirac did not know the sender's device yet.
- The desktop app can now fetch the pictures and stickers other people post as they arrive, so they open at once, as a Dirac server could: Settings > Media & Uploads > Pre-fetch, with the same limits and the same choice for each room. It is off by default and works while Dirac runs, also in the tray. Encrypted pictures stay encrypted on disk. It pauses while the connection is metered or the computer runs on battery, where the system says so.
- With the pre-fetch on, the desktop app also makes a thumbnail of an encrypted picture sent without one, as a Dirac server does, on Windows, macOS and Linux: in a separate process with no access to your files or the network, kept encrypted, and never sent to the homeserver.
- Messages no longer arrive late in encrypted rooms because the homeserver is slow to answer, or refuses, a request for someone's encryption keys: new messages, their keys and verification requests keep coming in meanwhile. Before, everything encrypted could stand still for a minute or more, with nothing on screen to say so.
- When the homeserver's answer gets lost on the way, Dirac notices it soon after it was due, drops the dead connection and asks again over a new one, instead of standing still for a minute or more without a word. While you are using the desktop or Android app, that takes about fifteen seconds at most, and a longer silence shows in the connection bar within half a minute.
- The "Connection Lost! Reconnecting..." bar also shows when the connection looks alive but nothing comes through, and goes only once the homeserver has really answered again.
- After the computer wakes from sleep, or changes to another network, Dirac reconnects at once instead of waiting for the old connection to give up.
- Behind a proxy that cuts quiet connections, the desktop and Android apps ask for shorter waits by themselves, so the connection no longer drops again and again.
- With developer tools on, Copy Diagnostics also lists when the connection to the homeserver stood still: when, for how long, and how the last request failed. It names no server, room or person.
- A browser tab of the desktop app no longer shows the Dirac server's note about single sign-on on the sign-in form: the tab and the app are the same computer.
- In a browser, Dirac no longer keeps a copy of a picture or file you sent once it is uploaded. Nothing read that copy again, and it could stay behind when the message was deleted.
- In the desktop app and on a Dirac server, the picture or file of a message deleted while it runs is no longer fetched again when something asks for it: its address answers that it is gone, the thumbnail a Dirac server made of it included.
- Clear Cache on a Dirac server that pre-fetches also deletes what was pre-fetched for the account, with the thumbnails made of it and its record of pictures no thumbnail could be made of; the pre-fetch settings and each room's choice stay.
- On a phone, verifying a device and everything about your recovery key (Verify This Device, an incoming request, comparing emoji, scanning a code, setting up or changing recovery, message keys, resetting your identity) is now a full page instead of a small window over the app, clear of the status bar and the cutout, with its main button in reach above the keyboard. Back closes it.
- On a phone, no dialog is drawn under the status bar, the cutout or the navigation bar anymore, and one taller than the screen scrolls from its title. This goes for the prompts to leave or join a room, to invite someone, to add an account or reset a password, for polls, jumping to a date and the rest.
- The last step of verifying with a QR code asks one plain question on the device that shows the code, whether the other one shows that the scan worked, and the device that scanned says to confirm on the other.
- A request to verify that came while Dirac was closed, in the background or still loading is there when you open it, for as long as it can be answered, also when it comes from a device that had only just signed in. One that ran out first says so, and one press asks that device again.
- When a new sign-in to your account asks to be verified, your phone tells you with a notification, also while Dirac is closed, and a tap opens that request. Such notifications have their own channel in Android's settings and go once the request is answered. They also go when another of your devices answered, or the new sign-in gave up, while Dirac was closed. Only a request from another device of your own account is told as a new sign-in. This works when the new sign-in is Dirac as well; a request from another app shows once Dirac is open. On a computer, the request also comes as a notification while Dirac's window is not in front.
- The mark next to your avatar for another device that waits to be verified no longer looks like the warning that this device is not verified. While a new sign-in asks to be verified, the mark is highlighted and opens its request.
- The questions Dirac asks once, such as whether to load media on mobile data, wait while a verification is shown. On a phone, one that opened under it could not be seen and kept its buttons from working.
- The media pre-fetch no longer misses pictures of messages the homeserver left out of a sync (many at once, or while Dirac was closed): they are fetched once Dirac reads those messages, in an encrypted room also without opening it.
- Clear Cache on a Dirac server and in the desktop and Android apps also drops the copies of pictures and files kept in memory.
- Clear Cache no longer fails with "the account was busy" while the pre-fetch waits for the key to a message, or while the homeserver leaves a request unanswered. A message that was being sent stays queued and goes out once after the clear.
- The media pre-fetch no longer gives up on a picture whose message arrives before the key to read it: it is fetched once the key comes.
- A room whose media pre-fetch is set to Never keeps nothing that was still waiting or being fetched when you chose it.
- On a homeserver that renews logins, a login can no longer end because two requests renewed it at the same moment (the second renewal used up the first one's new login); this could happen in the desktop and Android apps.
- With several accounts signed in, a request to verify comes up whichever account is open and wherever you are in the app, and says which account it is for. Before, it came up only while that account was the open one.
- In browser tabs of the desktop app and on a Dirac server, closing a tab while its pictures were loading no longer stops the pictures of every other tab until Dirac is restarted.
- Once a new device is verified, the shield in the sidebar goes away and stays away. Message keys that are still loading, or are checked again, no longer bring it back: Settings > Devices shows how far they are. The shield returns only when something needs you, such as your Recovery Key or verifying the device again.
- A verified device stays verified when the homeserver's answer about your devices is incomplete, such as one without the device's signature or without the device. Before, one such answer could show it as not verified, also after a restart. Only another identity, other keys or a wrong signature count against it, and once the homeserver answers correctly again, Dirac notices by itself.
- Comparing emoji ends on both sides also when both say "They Match" at nearly the same moment. Before, one of them could keep waiting for the other, and the verification never took effect there.
- Settings > Devices no longer says that a new device is done while message keys are still missing. Loading a large key backup could be cut off after 30 seconds and looked finished until it was tried again later; it now gets the time it needs and shows as loading until every key is here.
- A message whose key could not be fetched, because the homeserver did not answer or because another of your devices uploads the key only later, is asked for again by itself and turns readable where it stands.
- On a Dirac server and in browser tabs of the desktop app, a file whose sending is broken off, as by closing the tab, no longer stays on the disk until the next start. One that was uploaded whole and then never sent is deleted after a day.
- In the desktop and Android apps, a picture or file that fails to load through a fault in Dirac fails at once, instead of loading forever.
- Browser tabs of the desktop app use HTTPS where the computer trusts a certificate that Dirac makes for their address, so that a browser loads many pictures at once instead of six at a time. Windows and macOS ask you before they trust it; Dirac says so before the first Open in Browser, remembers a no, and Settings > Desktop has Use HTTPS for later. Linux asks nothing, and Dirac has every browser there trust it, Firefox and those installed as a Snap or Flatpak too. Tabs already open move over by themselves and stay signed in. In a browser that does not take the certificate, tabs stay on HTTP as before, without a warning.
- That certificate is made once and kept until Dirac is uninstalled: signing out of the browser tabs, a restart or an update does not ask again. Uninstalling Dirac on Windows, or its deb or rpm package, removes it.
- On Linux and Windows, the desktop app encrypts what it keeps about your accounts on your computer (your sign-ins, encryption keys, messages, drafts, settings, media cache and search index), with a key kept in GNOME Keyring or KWallet, or in the Windows Credential Manager. On macOS the data is not encrypted yet, and Settings > About says so. Files you download, open or share from Dirac are ordinary files and are not encrypted. Settings > About shows how the data on the device is kept; on Linux without a keyring that keeps the key on disk (or with only one that forgets it at logout) it stays unencrypted, says so there, and is encrypted on a later start once a keyring is available. It also stays unencrypted, and says why, when encrypting it fails before anything changed. While Dirac waits for you to unlock your keychain or keyring at its start, the window says so; a request to unlock it that goes unanswered for three minutes counts as declined. If the key is not available, also while a keyring that may hold it is locked, Dirac says the saved data cannot be opened and offers to try again, or to sign in again once you confirm, keeping the unreadable data in a separate folder.
- A room's unread count no longer drops back for a moment while new messages arrive faster than the app syncs, as it sometimes did on Synapse: what it shows only goes down when you or another of your devices read the room, or a message is deleted, also across a restart of the app.
- An open room no longer misses messages until someone writes again when the app catches up after a break and the newest message came from someone you ignore.
- After you ignore someone, a search you go back to no longer quotes what they wrote above the replies to it.
- On Synapse, a thread where only someone you ignored had replied comes back to the Threads list as soon as you stop ignoring them. Before, it stayed away until you opened the room again.
- Starting Dirac again right after closing it no longer fails to open an account when the disk is busy: it waits for the account's files to be closed. Before, it gave up after five seconds, and the account stayed closed until the next start.
- When the homeserver loses the signature that makes a device verified, that device uploads it again by itself, without asking anything. Before, your other devices could go on showing it as not verified for good.
- When clearing an account's cache is refused because its sync was slow to stop, the account goes on as before. Before, it could stay without new messages until Dirac was started again.
- Dirac starts in your theme also when it ended right after you chose it. Before, an Android app that Android ended within seconds of the change first showed the theme before it, and so could the desktop app after a crash.
- You show as online again with the first click or key after you were shown as idle, also when the computer has just woken from sleep.
- Loading Dirac again in the browser no longer brings encryption to a standstill now and then. If the tab was reloaded at the wrong moment, messages were neither decrypted nor sent, and verification did nothing, until it was loaded once more.

## [v2.0.0-alpha.5] - 2026-12-10

- A room that was open, or readied in the background, while the device was off or asleep now loads by itself the messages written meanwhile right above the newest ones, so it opens on a full screen without a scroll.
- A room you have just opened no longer shows, for a moment, a row for missing messages between messages that follow each other.
- Clear Cache in Settings > About now also removes the pictures and files the app keeps on this device, so they are loaded again from the server; files of messages not yet sent stay. Its description now says plainly what is removed and what is kept.
- In the desktop and Android apps and on a Dirac server, a picture or file you opened leaves the device's cache when its message is deleted or you leave the room, also when the message itself is no longer kept on the device, and the app no longer answers it from memory afterwards.
- The desktop app can open Dirac in your web browser too (Open in Browser, in the tray menu or in Settings, Desktop): the tabs use the app's own accounts beside its window at an address of their own that only this computer can reach, and they reconnect by themselves when Dirac starts again. Nothing listens until you use it; Sign Out Browser Tabs in Settings, Desktop signs every browser out and stops listening until the next Open in Browser.
- In the web client, a picture never ends as a broken image when the homeserver has trouble: a picture whose download failed or arrived cut short is fetched again by itself a few times, saying "Trying again…" over its place, and only then offers Retry, which now fetches it afresh instead of showing the same broken copy. A link preview's picture is no longer lost when many other previews are shown in the meantime.
- With developer tools on, Settings > Developer Tools has Copy Diagnostics: it copies what the tab recorded of its pictures loading and failing (by cause), its connection to the homeserver and its background workers, for a bug report. It holds no messages, tokens or IDs.
- Dragging a space, a folder or an account on the rail, by mouse or by finger, now looks lifted: the carried copy is a little larger with a soft shadow, and the place it left stays as a faint placeholder until it is dropped.
- On a touch screen (the Android app, and phones and tablets in a browser), the spaces on the rail and the account groups can be reordered as with a mouse: press and hold one until it lifts, then drag it where it should go; the rail scrolls by itself near its ends, a second finger or Escape puts it back, and holding without moving still opens the menu. With a keyboard, Alt+Up and Alt+Down move the focused space or account.
- Calls on a Dirac server now go wholly through the server by default, their sound and video included, so that the call service and the call's server see only the server's address, never your device's. The server's call relay needs its UDP port (3478) published, as the example `compose.yaml` now does; a call that cannot reach it ends within seconds and says so, with the port and the fix, and never connects another way. Sending the media from each device to the call's server is now a choice of the server's owner (`DIRAC_SERVER_CALLS=direct`). Its owner can also turn calls off (`DIRAC_SERVER_CALLS=off`).

- On a Dirac server that pre-fetches, an encrypted picture sent without a thumbnail gets one made on the server, so the timeline loads a small picture instead of the whole file. It is made in a separate process with no access to files or the network, kept encrypted like the rest, deleted with its message, and never sent to the homeserver. A picture that cannot be made smaller is shown as it is and not tried again.
- On a Dirac server that pre-fetches, a picture in an encrypted room that arrives before the key to read it is now fetched once the key comes, instead of not at all.
- Escape ends a message edit or drops a reply also when the last word in the message box starts with `:`, `@`, `#` or `/` but no suggestions are shown.
- When the homeserver's answer about your key backup cannot be read, Dirac says so instead of only trying again in silence.
- In the web client, pictures are asked for again more gently when the homeserver is overloaded: one request checks whether it answers again before the others try, and a picture you scrolled away from is no longer fetched again.
- A file that was uploading when the homeserver ended your session for a moment is sent once the session comes back, instead of failing, or in the browser being lost.
- Messages from someone you ignore no longer show in a thread you open later, or in the pinned messages list. The pin itself stays, and the message comes back in its place if you stop ignoring them.
- A browser without Web Locks is told that Dirac cannot run there, instead of letting an older and a newer version of Dirac in two tabs use the same account at once.
- The pinned messages list changes in place when a message is pinned or unpinned, instead of emptying and loading again.
- A room opened on one message (a jump or a link) keeps the messages it shows when you ignore someone: only theirs go.
- Search on this device finds every message of an encrypted room, also when several arrived at once or while Dirac was closed: before, on some homeservers only the newest of them went into the device's search index. Messages missed this way since this device signed in are fetched again by themselves.
- In the web client, what a tab was loading or saving when a new version opened in another tab is now finished on the new version instead of failing. Only an action that must not happen twice, such as creating a room, says that it may or may not have been done.
- A room you have open keeps the messages you were reading when Dirac catches up after time away or a dropped connection: the view no longer jumps to the newest messages and pictures no longer load again. Messages that arrived while you were away and were not caught up load in place as you scroll to them.
- Ignoring someone takes their messages out of the rooms you have open where they are, instead of reloading those rooms.
- Search no longer says "No results" for a moment before its results show, while this device's search index is still opening or while a new search runs after one that found nothing: it says "Searching…" until the search answers.
- The `@` suggestions in the composer list first the people who spoke in the room most recently, or whom you mentioned there in a message you sent, newest first, instead of putting someone who never says anything at the top. Names that start with what you typed still come before other matches. A suggestion you pick and then delete before sending does not count. Dirac keeps who spoke when on your device only.
- Your presence follows whether you use Dirac: you show as online while you use it, and as idle once you have not used it for ten minutes. While Dirac runs, you are never shown as offline just because no window shows it: the desktop app closed to the tray, a minimized window and a hidden browser tab all show you as idle. You show as offline once Dirac quits or you sign out. On Android, the app in the background lets you go offline, so that it does not keep running only for your presence. A status message set in another app is kept.
- After a web update moves an open tab to the new version, or the connection to a Dirac server comes back, Settings > Devices and the shields in the sidebar keep showing what they showed, marked while it is checked again, instead of going back to loading; the unverified-devices shield no longer appears for a moment while the list is read again.
- Device verification no longer flickers to Unknown or “Checking…” after a reconnect or a change to your devices’ keys: Settings > Devices, the shield in the sidebar, the result of a verification and the Message Keys status keep what was last known, with a small mark while it is checked again, and Verify, Try Again and signing out wait for the new answer. A sign-out password you are typing is no longer lost when the device list refreshes. If the check does not answer, the status says it could not check and tries again, and Set Up Recovery explains when this device must be verified first instead of setting recovery up.
- Search shows its first results as soon as either this device's index or the homeserver answers, instead of waiting for the slower of the two. Results that come later go in where their order puts them without moving the one under your pointer or at the top of the list, and the header says "Searching…" until the first results arrive instead of "0+ total results".
- The room's header, with its search bar, runs across the whole room above the member list and the search results, which start below it, instead of the search bar looking like the top of the member list.
- The notifications inbox no longer drops a room's messages from the list, or turns their quoted replies back to loading, each time a new message or read receipt arrives in that room: what is listed stays in place, and a message leaves only once it is read, deleted, or its room left. The message you are looking at stays where it is when newer ones arrive above it.
- With developer tools on, Settings > General has a Time Zone setting: every time and date Dirac shows on this device (beside messages, date lines, Today and Yesterday, search and its date filters, the inbox, devices, Jump to Time) can follow a zone you pick instead of your system's. It stays in effect when developer tools are turned off, and System goes back to your system's zone. It is kept on this device only and never sent anywhere.
- When the room list's connection to the account ends with an error and opens again by itself, the app no longer covers everything with the loading screen meanwhile; it does so only while the account itself starts again.
- A pinned-message notice in the timeline keeps showing the pinned message while it is looked up again, instead of “Loading message…”.
- In room settings, the list of local addresses and the Publish to Directory switch stay on screen while they are read again after a change, instead of turning into “Loading...” or a spinner; the developer tools' state and account data lists stay too after a save.
- A new invite no longer turns the whole Invites page into a spinner while its sender is looked up: the invites already shown stay, and the new one joins its list once it is sorted.
- Filtered lists keep their results while what they list changes: the room switcher (Ctrl+K), the member list filter, the `@`, `#`, `:` and `/` suggestions, the invite dialog's suggestions and the emoji board's search no longer go blank, show the unfiltered list for a moment or close and reopen when a room, a member or a pack changes.
- A room's threads, its emoji and sticker packs, its member list, who is online and who is typing no longer disappear for a moment when Dirac reconnects to its server, restarts its sync or starts again, and a room's packs no longer stay gone when the homeserver cannot be reached: they stay as they were until the homeserver has answered.
- The notifications inbox no longer drops a room's messages from the list, or turns their quoted replies back to loading, each time a new message or read receipt arrives in that room: what is listed stays in place, and a message leaves only once it is read, deleted, or its room left. The message you are looking at stays where it is when newer ones arrive above it; at the very top of the list newer ones show at the top, or, while your pointer or finger is on the list, as soon as it leaves.
- The pictures and files of a deleted message leave the device's media cache right away, whoever deleted it, and so do those of a room you leave, are removed from, or forget.
- A Dirac server with a store key can fetch the pictures and stickers other people post as they arrive, so they open at once. Switch it on under Settings → Media & Uploads → Pre-fetch, where you also set how much storage and network it may use, the largest picture, whether videos are fetched too, and whether large public rooms are included; a room's own choice (Default, Always or Never) is in its settings under General. It is off by default, fetches only new posts, keeps everything encrypted, and deletes a picture when its message is deleted, you leave the room or you ignore its sender.
- A link to a reply in a thread keeps the reply on screen where it was sent, instead of losing it to the newest messages when the reply is near the end of the room.
- A key backup made before your account had its cross-signing identity, as at your first sign-in, or kept when you reset the identity, is now signed by the identity. A new sign-in that you verify with your recovery key restores your older messages from it by itself, also after the device that made the backup was signed out, and the backup no longer shows as untrusted.
- A room with unread messages opens at its New Messages line also on homeservers that send little history at first, instead of at the bottom with the room marked as read.
- Escape marks a room as read also while its call fills the view without the chat.
- A message you are editing stays open with what you typed when you scroll to the end of a room you opened at an older message; the room follows new messages again once the edit is saved or canceled.
- When loading message keys from your key backup fails on a verified device, the Message Keys warning offers Try Again.
- An account no longer occasionally stays shown as signed out or as still loading right after you log in or open Dirac, and its name, picture, and unread counts no longer occasionally miss an update.
- Dirac can run as a server you host yourself, in Docker: it stays signed in to your accounts and keeps syncing while no tab is open, and you use it from browser tabs that sign in to it with the server's secret.
- The Dirac server can encrypt everything it keeps about your accounts (their stores, search indexes and sign-ins) with a key you keep apart from its data.
- A browser signed in to a Dirac server stays signed in, also across restarts and updates of the server, until you sign it out with Sign Out of This Server in Settings, General.
- A browser that uses a Dirac server contacts that server and nothing else, and refuses on its own anything else a page would ask: link previews there show the homeserver's preview instead of YouTube's player or fxTwitter's, and pictures from elsewhere on the web are not loaded. Single sign-on, which opens the homeserver's page in the browser, says so on the sign-in form.
- A file downloaded through a Dirac server that turns out damaged at its end now always fails as a download: the browser never gets the whole of it.
- Fetching a room’s older messages for search tries again by itself when the connection to the homeserver drops, and a request that fails for want of a connection now says so in words (“The connection to the homeserver was lost.”) instead of an error naming the server’s address.
- Escape in a room takes the Jump to Unread and Mark as Read buttons away along with the New Messages line, and it marks the room as read at the first press when the last word in the message box starts with `:`, `@`, `#` or `/` but no suggestions are shown. A room read on another device also loses those buttons.
- In the web client, an update button appears at the bottom of the left rail when a new version is out; it names the new version, or for a new build of the version you have, when it was built. It turns amber when the version you have open can no longer load all of its parts. Clicking it reloads every open tab into the new version, keeping your open rooms, drafts, replies, attached files, a message you were editing and where you were reading; it waits for messages and files still being sent.
- In the web client, opening a new version in one tab no longer replaces your other open tabs with an "Update Ready" screen: they keep working on the new version's backend and show the update button until you choose to reload. A message or file still being sent in one of them finishes first. If the new version cannot work beside them, the new tab waits instead and offers to update the others.
- The version on the About page no longer breaks across lines on phones.
- On phones, room and space settings show the picture above the name, and an emoji pack's Delete button beside View.
- On phones, Account shows Optimize profile pictures on its own row, and the Blocked Users and Hidden Media Users tabs keep their names on one line.
- On phones, a setting's controls move below its name and description instead of squeezing them, on every Settings page and in room and space settings, and image compression thresholds use the full width.
- On phones, options too wide to sit beside their setting show below it: download filenames, image quality, notification modes, room and space permissions, device verification, and Encryption Backup.
- Search no longer finds a deleted message when Dirac goes on catching up a room after a restart.
- A deleted pinned message or replied-to message no longer shows its text again after Dirac stopped while reading a room whose messages are not in the search index.
- Turning off message indexing while Dirac is starting stays off, also when the search index is reset afterwards.
- On Android, the notification for an edit of a deleted message is taken down even when the deletion becomes known only after Dirac was offline for a long time.
- A homeserver that is down or slow can no longer sign you out: Dirac signs in without a session that has to be renewed, as v1.9.x did. An account that is already signed in with a session that has to be renewed keeps renewing it until you sign in again on that device.
- An account whose homeserver refused its sign-in once while renewing it reconnects by itself instead of staying disconnected.
- On Android, reopening Dirac while it renews a sign-in waits for the renewal to be saved, however long the homeserver takes to answer, so the sign-in is not lost; notifications that arrive meanwhile are still shown, and Android does not report Dirac as not responding.
- On the desktop, quitting Dirac while it renews a sign-in waits for the renewal to be saved, so the sign-in is not lost; opening Dirac again meanwhile opens it, and it connects once the renewal is saved.
- In a browser, closing the last Dirac tab while it renews a sign-in asks you to stay until the renewal is saved: closing it then could lose the sign-in.
- Dirac waits longer for a slow homeserver to answer a sign-in renewal, instead of giving up on an answer that would have kept the sign-in.
- A sign-in the homeserver refused while it was failing comes back by itself once the homeserver accepts it again, checked again and again and whenever you return to Dirac.
- On web and desktop, message search opens beside the room: a search bar sits at the top right of the room, above the member list, and results show in a column next to the messages, so you can open one result after another without leaving your search. In a space it searches the whole space by default, encrypted and other rooms together in one list; the bar's menu narrows it to the room you are in. Every filter of the full-page search is there too: the bar's menu lists them (from a person, mentions, attachments and links, sites, reactions, rooms, dates, and the order), a filter you pick shows in the bar, and the results column has Filters and Sort buttons. The arrow keys move through the bar's menu and Enter picks; Escape closes the menu, then the results, and puts you back in the message box. Phones and narrow windows keep the full-page search, which now shows the same one list of encrypted and other rooms instead of two tabs: every filter shows before you search, and once results show the filters fold into one Filters button beside the order, so the results come first, also on a phone. A filter chip in the bar always shows enough of its name to read; where there is no room for one, the bar shows only how many filters are picked. Each filter has one name everywhere search shows it, the plain one of the bar's menu (such as "From a person" or "Every room"). A search field whose hint is longer than the field, such as "Search" followed by a long space name, ends it in an ellipsis, also while you are in the field, instead of cutting it off mid-letter; the filters show the space as "All of" its name, and a person picked as a filter by their name, with their user ID when you point at it.
- Search filters for people, mentions, attachments, links, reactions and dates now work in rooms that are not encrypted too, in the full-page search and beside the room.
- The member list starts with its member count; the magnifier next to it opens the member search. The members button in the room header opens and closes the list.
- Loading a room’s older messages, showing images and files, and saving a file try again by themselves when the connection to the homeserver drops before the answer, instead of failing at once.
- In the desktop and Android apps, a connection that is slow to answer for a few seconds no longer fails every request on it at once (sync, images and older messages together), and a request the homeserver turns away unprocessed, as it does when it closes an idle connection, is sent again.
- When renewing a sign-in, sending a message, sharing a room's history, or loading a call's pictures fails for want of a connection, Dirac says so in words, as for any dropped connection, instead of showing an error with the homeserver's address.
- A busy homeserver that turns the sync away for a few seconds (“Server is unavailable”) no longer shows the connection as lost: the app keeps asking and carries on once the homeserver takes requests again.
- When the homeserver goes on turning the sync away (overloaded, or down behind a server that answers for it), “Connection Lost” shows after about ten seconds and stays until the homeserver answers again, instead of coming and going or showing only after half a minute.
- Submitting the login, registration, or password reset form twice before it finishes no longer sends a duplicate request or discards a completed sign-in.
- Going back from a search result no longer focuses the search box or pops up the keyboard over the results on phones.
- Logging in again after a session ends keeps your account’s place, search index, drafts, and settings on this device, instead of deleting this device’s data for the account.
- The Message Keys warning no longer appears when your homeserver briefly fails to answer a check of your key backup, and no longer stays until you restart Dirac.
- After you log in again, this device keeps the message keys of the device that was replaced, for at most three replaced devices, and deletes them at the latest 30 days later. Signing out or removing the account deletes them.
- The Message Keys warning no longer shows your homeserver's error messages, and no longer appears when your homeserver fails to send your key backup for a moment: Dirac tries again.
- The Message Keys warning no longer flickers when your homeserver sends updated device keys.
- Dirac no longer loses the connection when several requests find your session expired at the same time.
- In the browser, Dirac reconnects within seconds after your homeserver comes back from an outage, and the Connection Lost banner stays steady while it is away.
- Images load without pressing Retry when your session is renewed or your homeserver briefly refuses or drops a request.
- The Connection Lost banner no longer flashes when your homeserver is slow, refuses a request, or renews your session: it shows after a few seconds without a connection.
- After you log in again and verify the new sign-in with your recovery key or another device, messages that only the replaced device could read become readable: its message keys are copied into the new sign-in only when it is verified under the same identity as the replaced device, and are deleted once the new sign-in holds every one of them. Keys that another member shared with the replaced device as room history, keys that do not match the ones the new sign-in already has, and keys that cannot be read are not copied; while any of them is missing, the replaced device's keys stay, are checked again each time the app starts, and are deleted 30 days after you logged in again.

## [v2.0.0-alpha.4] - 2026-12-08

- Devices shows how many message keys could not be loaded from a completed backup restore. Done dismisses the Message Keys warning.
- On Android, the keyboard keeps the latest message above the composer after you scroll to the bottom of an unread room.
- Drag account pictures to reorder accounts on this device.
- A large verification button appears below your account picture when this device needs to be verified.
- Device verification prompts open over Settings. On Android, Back closes the prompt first.
- Device names and last activity have room to wrap on phones, with device actions on separate lines.
- Dirac no longer crashes on startup on Android 10 through 12.
- Dirac asks you to update Android System WebView when it is too old to show the sign-in screen.
- Tapping a message notification opens its room even when Android is restoring Dirac's task.
- Opening an account that needs you to log in shows the reason and lets you continue from the account you already have open. An account that is still starting gets time to open.
- Android Back closes account recovery while keeping the open settings editor and its unsaved changes.
- An account can recover when its homeserver refuses one session renewal and accepts the next.
- Dirac keeps your last known profile picture and display name when it restarts before your homeserver can provide them.
- On phones, profile chip menus open over the profile. Back closes the menu and leaves the profile open.
- Profile chips are the same height on phones.
- Bottom sheets have a short, centered drag handle.
- Android asks for microphone and camera access when you start a call or open the verification scanner. Declining or dismissing the prompt ends the call attempt. If Android stops asking after repeated denials, Dirac offers to open Android's settings.
- Android message notifications show the sender's picture, with the room's picture for group conversations and the other person's picture for direct chats.
- When a newer web build takes over, Dirac waits for a session renewal already in progress to be saved, even when storage is slow.
- An account whose session ended shows a sign-in warning on the rail.
- An account can open while Dirac is still checking this device's verification.
- Opening a notification or message link at the end of a room keeps the newest messages in view as they arrive.

## [v2.0.0-alpha.3] - 2026-12-08

### Fixed

- An open thread removes a deleted reply even if the deletion reaches this device before the reply finishes syncing, or the thread misses an update while reconnecting.
- Recent Mentions updates when you remove your room nickname, even if a page of results is still loading.
- Escape keeps unsaved settings edits when Save rejects them.
- A room opened offline shows its New Messages line once Dirac reconnects and confirms there are unread messages.
- When the homeserver stops accepting the place a room's search history download had got to, Dirac goes on from where the page before it started, so no messages of the room are left out of search.
- Resetting a search index that cannot be read keeps your choice to index messages.
- Right after Dirac restarts, pinned messages and View Source no longer show a deleted message's text while the deletion is still being found again.
- Android removes deleted message notifications after a restart even if Dirac could not read its notification list when the deletion arrived.

## [v2.0.0-alpha.2] - 2026-12-08

### Added

- Test installers for Windows, macOS, and Linux run alongside the regular Dirac app and keep their own data.
- After you sign in on a device that is not verified, Dirac asks you to verify it right away, with your Recovery Key or passphrase or with another of your devices. Choose "Continue for now" to skip; the reminder in the sidebar stays. An account without device verification is offered to set it up. Dirac asks once per sign-in, not each time it starts.
- Add Account signs in another account while you stay signed in to the ones you have, with a password or single sign-on, on any homeserver. It opens over the page you are on: Cancel, Escape or Back returns you there, and the new account opens at its Home. Single sign-on opens in a window of its own, so the page you are on, a call in it and unsent text stay as they are. A sign-in you cancel does not sign the account in, even if the homeserver answers later. Signing in to an account that is already signed in goes to it and says so.
- Home holds your direct chats and your inbox in one list: Notifications and Invites at the top, then pinned rooms, People (direct chats, with + to start one), Rooms (with + to create a room or join one by its address) and muted rooms. Its menu marks the people or the rooms as read. The list keeps itself current: a renamed room moves to its place, a direct chat with new activity moves to the top of People, and a room's link follows a change of its address.
- The Android app shows system notifications for messages and invitations, for every signed-in account: one conversation per room with its latest messages, grouped by account, with Dirac's own sounds in channels you can tune in Android's settings. The lock screen shows only the room's name. Notifications arrive while Dirac runs and, for each account whose homeserver delivers them through Dirac's push service, also while Dirac is closed or swiped away. An encrypted message shows its text once its key has reached the phone; until then the notification says a message arrived, without its text.
- On Android, tapping a notification opens its account at the room and the message, also when Dirac was not open. With more than one account signed in, each notification names its account.
- On Android, Dirac asks once after you sign in whether it may show notifications. Settings > Notifications shows whether Android allows them, with Allow or Open Settings, a Show Message Content switch (turning it off also takes the text out of notifications already shown, and the row says so if the device could not save the choice), a test notification, and whether each account is notified while Dirac is closed.
- On Android, notifications are shown only for messages you have not read, in rooms you have not muted (also muted in another app): a late push of a message you read on another device shows nothing, also when you read a later message there, and a notification goes away once you read its message or mute its room, also when it was on its way while you read. Server clocks do not decide what counts as read. A notification is taken down when its message, or the message it edits, is deleted, and Dirac keeps trying until Android has closed it, also after a restart; a retried notification never brings deleted text back.
- On Android, notifications survive an unreachable homeserver: a notification that cannot be fetched yet is kept, however long that lasts, and shown once the homeserver answers, without holding up your other accounts, and repeated pushes of one message are stored once. When more messages arrive for an account than Android can show, Dirac keeps the newest and, once the homeserver answers, shows what is still unread from the rest. A message that arrives while Dirac reconnects its notifications is still notified, and your homeserver retries a push that could not reach the phone for a moment.
- Settings > Messages has a Name Colors from Profile Pictures switch, off by default: with it on, a sender's name in the timeline, in the quote above a reply and on their profile takes a color from their profile picture once that picture has loaded. Senders without a picture, with a gray one, or whose picture cannot be loaded keep their role's color.
- The notice that an account's session has ended or expired says why, as Dirac recorded it on this device, and when: your homeserver refused to renew the sign-in, asked for a new login or no longer accepts the sign-in, or Dirac could not start the account on this device.
- Settings > About lists Cinny and its license in Credits.

### Changed

- On a phone, a room's top bar keeps call, search and the menu, with the room's whole name beside them; Members, Pinned Messages and Recent Mentions are the first entries of the menu.
- Dates follow the date format chosen in Settings > General everywhere: the day dividers in the timeline, a room's intro, Jump to Time, the image viewer's details, link previews of posts, the date filters of message search and a room's search index page.
- Dirac has its own logo: on the sign-in page, the start screen, Welcome and About, in the browser tab and in the system tray (with a gray dot for unread messages and a red one for mentions), as the app icon on the desktop and on Android (also as a themed icon and on the start screen), and in the status bar for Android notifications.
- New colors in light and dark: plain gray surfaces, gray for the selected room, blue only for main buttons, links, switches and focus, yellow for messages that mention you, and red counts of mentions. Menu entries, option buttons and selected choices are gray with plain text, and red buttons such as Delete and Logout are easier to read in the dark theme. The theme choice is Light or Dark.
- Dirac opens in your theme: the sign-in page; the desktop app's window and its single sign-on window from their first frame, with no white or gray window before Dirac appears, also on a first start with a dark theme on a light system; and on Android the splash screen, the window before Dirac appears and the status and navigation bar icons, also when your theme differs from the system's or changes while Dirac is open (on Android 10 to 12 the splash screen follows the system's theme). In a browser that colors its toolbar to match the page, the toolbar follows Dirac's theme.
- An unread room shows its name in bold with a heavier icon instead of a dot; rooms with mentions still show their red count, now easier to read in dark.
- The sign-in page has a plain background.
- Avatars share one rounded-square shape at every size, switches have a white knob on a filled track, and a focused field or room shows a blue focus ring.
- The room header shows a plain room icon for rooms without a picture, and headers have a soft shadow.
- Settings group the rows of each section into one card with dividers.
- The message composer has no border.
- Emoji are always shown as Twemoji, avatars are always rounded squares, the people following the conversation always show as small avatars under the composer, names take their role's color (each person has a color of their own in direct chats) unless Name Colors from Profile Pictures is on, and messages use the Modern or Compact layout: the Twitter Emoji, Round Avatars, Avatar Following Indicator and Legacy Username Color settings and the Bubble layout are gone.
- The rail on the left shows each signed-in account as a group: its picture opens its Home and counts its direct chats, rooms and invitations, and below it are its spaces and folders and an add button. One click on any of them opens that account where you left off. A group collapses to its picture. Explore Community is in the add button's menu, and Search Messages, Find Rooms and Settings sit at the bottom of the rail. The reminder to verify or set up recovery is a small shield on the account's picture. The menu of another account's space has the same entries as for the open account: Invite and Space Settings open that account at the space first, and Unpin takes the space off that account's rail right away; clicking outside or pressing Escape closes it.
- Switching accounts keeps the window and the rail on screen, with no loading screen, and with every account's and space's picture in place; Back returns to the account you came from.
- Dirac has its own icon set throughout the app, drawn from Phosphor Icons, with matching outlined and filled versions.
- In the Android app on a phone, the rail, the room list and the page reach under the status bar and the navigation bar in their own colors, and menus that open from the bottom reach the screen's edge.
- On a touch screen, a tile on the rail takes taps across the rail's whole width, and tapping it does not leave its name in a bubble over the room list.

### Fixed

- The Windows desktop app loads pictures, avatars and custom emoji, which it refused to show.
- An open browser tab can keep loading parts of Dirac after a new web build is deployed.
- The "New Messages" line is placed once when you open a room, above the first message you had not read, and stays there until you have read the room and scrolled past it, or until you use Mark as Read or Escape. Messages that arrive while you are looking at the room get no line; messages that arrive while the window is in the background get one line, above the first of them. Showing hidden events keeps the line. A room you have read to the end opens at its end with no line, also when its newest message is your own or another app marked it read.
- Screen readers say a space's or folder's name on the rail, also when it has no picture.
- Escape closes a dialog or menu also while you type in one of its fields, such as Invite, Report, Join with Address, Add Account, Jump to Time, the room and space settings and the emoji board's search; an open list of suggestions closes first. From a field you have typed into, or while an input method is composing, Escape keeps the dialog and your text.
- Notifications leave out a message that was already deleted when it reached this device, also when its encryption keys arrive late.
- On a phone, the room list beside the rail stays in place, and a room slid aside lets go of the keyboard.
- On a narrow phone, the image viewer's zoom buttons no longer sit under its gallery button, and at a large Page Zoom they move to a row of their own so every button stays on the screen.
- Home's Notifications shows its loading cards until it has its answer, instead of briefly saying you have read everything, keeps what it shows while it checks again, says so when it cannot check, and fills in as rooms sync and their counts catch up, without a manual refresh. It drops a message as soon as you ignore its sender, also on another device, and lists a message its author edited to mention you, also when you had read it before the edit.
- The emoji board no longer offers the newest emoji that Dirac's emoji font cannot draw yet; they showed as a box with a code.
- On a phone, Invite, Jump to Time and Leave Room from a room's menu close the menu as they open, instead of opening over it.
- Where a message is quoted or previewed, Dirac does not show the name or words of someone you ignore: a reply to them reads "Failed to load message" whether or not the room shows their message, and pinned messages, a room's thread list, Notifications and search results leave them out, also after a reload. Message search leaves out their messages, also when it counts results. All of it shows again once you stop ignoring them.
- A thread's summary under the message it starts at (its number of replies and the latest one) stays after Dirac is reloaded or restarted.
- A reply shows the message it answers instead of "Failed to load message" when that message is loaded later, such as one right above it after a reload or further up once you scroll to it, and when the room has not loaded it at all: Dirac fetches it, a few at a time, waits as long as the homeserver asks when it is busy, and decrypts it once its key arrives. "Failed to load message" is left for a message the homeserver does not have or will not show. A reply to a poll shows the poll's question.
- The quote above a reply shows the quoted message as it reads after its latest edit, also on homeservers that do not send edits along with the message, and drops an edit once that edit is deleted. It does not show a message this device knows was deleted, also when you come back to a room after a while, and quotes of a room's messages are not loaded or shown after you leave it. Pinned messages, Recent Mentions and message search results show the message a reply answers above it, like the room does.
- In a room with many pinned messages, an older pinned message that is deleted or edited while Pinned Messages is open shows the change, also when it was being loaded at that moment.
- Message search results show each sender's current name and picture in the room, in encrypted and unencrypted rooms, also in rooms you have not opened yet and after the sender has left; where Dirac cannot read a sender's room profile they keep the name and picture the homeserver supplied. Results name the people a message mentions as Dirac knows them instead of by their user ID.
- Sender portraits in the room timeline update when people change their profile pictures.
- Unencrypted search matches an edited message only on its current text (a result already on screen whose message is edited stays in the list), takes a deleted message, or the text of a deleted edit, out of results already open or still loading, and still shows its results when Dirac cannot check one of them with the homeserver; that result shows as the homeserver found it.
- Search results never disappear while you look at them: a refresh, new messages, a slow or refusing homeserver, or the search index moving on only add results or update them where they stand. A result goes only when its message is deleted or you leave its room, and the count of results never drops back or reads 0 meanwhile. When a search fails, its results stay and a line says some may be missing, with Retry. A new search keeps the results before it on screen, dimmed, until it answers, and results that arrive above the one at the top of your screen do not move it. The suggestions in the search filters likewise stay while they are read again, and say so when a read fails.
- The number of search results counts only the results you can see: while more can still load it reads, for example, "20+ total results", and once all are loaded it is exact. It does not go down as more results load.
- While Dirac is still fetching older messages of the rooms you search, an encrypted search that finds nothing says "No results so far" and shows results as they arrive, instead of "No results found".
- Going back from a message you opened in message search, with Back, the back gesture on Android or the back arrow, shows the search as you left it: the same results at the same place, without loading them again.
- Where you are in message search results is kept in the address: reloading the page, restarting the app at that address, or going back to a search after a reload opens it with the same result on screen (it reads up to 10 pages, 200 results, to find it).
- Custom emoji in messages and search results load when the browser reports being offline but the homeserver can still be reached, and an emoji whose picture has not loaded shows its shortcode once, as :star: instead of ::star::.
- Recent encrypted messages become readable without a reload when another device backs up their missing keys, and keep looking for their keys while the homeserver is briefly unavailable or asks Dirac to slow down.
- An account stays signed in across reloads and restarts on homeservers that renew sign-ins every few minutes: Dirac saves each renewed sign-in before using it, where a reload at the wrong moment, or a save that failed, could leave the account unable to continue and shown as signed out by its homeserver.
- Dirac does not sign an account out of a device on its own when its session cannot be used, for example after a reload, or when the account cannot start on the device: it says the session has ended, without blaming the homeserver when the homeserver did not end it, and keeps the account and its keys on the device until you choose Log in again or Logout.
- A deleted message stays deleted in the timeline, pinned messages, threads and timelines opened at a message, also when Dirac learned of the deletion from a notification, a search or a jump to a message, after a restart, and when a delayed send confirmation or an older thread preview arrives later.
- A room's preview in the room list drops a deleted message, or the edited text of one, as soon as you delete it, while the deletion is still waiting to send.
- A room's thread list and an opened thread do not show the text of a deleted edit, also when opened again or after a restart, and a reply you delete leaves the list at once, before the deletion is sent. On homeservers that send a thread's replies without their edits, such as Tuwunel, the list shows a reply's edited text also on a device signed in after the edit.
- A message decrypted with a room key that was later replaced by a different one keeps its own shield instead of taking on the new key's, shields stay current in timelines opened at a message, and a room preview ignores an unencrypted edit of an encrypted message.
- A deleted verification request does not start a verification when its key arrives late.
- A room no longer stops updating, its messages and thread list included, when encryption keys arrive while its older messages load.
- In a browser too old to keep Dirac to one tab (without shared workers and Web Locks), Dirac says so instead of starting, since two tabs running the same account could end its session.
- In the browser, encrypted search starts on a slow connection instead of failing after it tried a few times, and downloads what it needs only once.
- If encrypted search cannot start, it tries again with the index you already have; if that fails too, it says that your index is kept and that reloading (or, in the app, restarting) Dirac tries again. Resetting the index is suggested only when the stored index itself cannot be read.
- A reload or exit while Dirac fetches a room's messages no longer clears the room's search index or restarts its history download.
- Pinned messages, reply previews and View Source no longer show a deleted message's text while Dirac is still taking it out of search, and a message that quotes a deletion in its own content no longer disappears from search.
- If the homeserver stops accepting the place where a room's search history download had got to, Dirac asks the homeserver where the history before the oldest indexed message begins and goes on from there, keeping what is already indexed, instead of retrying the same place and leaving the room out of search for good.
- A message deleted while Dirac was stopped in the middle of loading it no longer stays searchable.
- Messages in public rooms send promptly and rooms are marked read promptly in the browser when several accounts use the same homeserver.
- Having a room's newest message on screen, or scrolling to the bottom, marks the room as read, also when where you stopped reading is far back in its history or Jump to Unread is showing, so the room does not reopen at the same place every time. A room opened at its newest message stays there instead of drifting up while the messages below it finish loading.
- A room is marked as read only up to the newest message that was fully on screen: not while a dialog, the image viewer or the room list covers it, and a message that arrives as you open the room, or just as you look away, stays unread until it is shown.
- A link preview you have already seen appears with its message when you come back to a room, instead of loading again and pushing the room's messages up, and a preview's picture that has to load again keeps its place in the card. A room scrolled up even a little from its bottom stays where you put it when a new message or a preview arrives.
- When the homeserver refuses to mark a room or a thread as read, Dirac marks it on the next try, and Jump to Unread, with its Mark as Read, stays until it has.
- Reading a room does not mark the replies in its unopened threads as read; Mark as Read and Escape still read everything. An Escape that closes a dialog or the message box's suggestions, ends an edit or drops a reply does not mark the room as read.
- Marking several rooms as read at once leaves unread a message that arrives while it works, and a room you mark as unread on another device meanwhile.
- A mention shows the person's name as soon as Dirac knows it, also when the room's members load after the message is shown.
- The message you jump to from a reply, a link, a notification or a search result is highlighted for two seconds instead of blinking without end.
- Debian package managers recognize Dirac prereleases as older than the stable release.
- Dirac takes up less disk space on Linux and macOS.
- Settings > Devices keeps your selection and the device dashboard during refreshes. When it cannot refresh the device list or check device verification, it says so, pauses its actions and offers to try again.
- This device counts as verified only under an identity it verified itself: when another device or your homeserver replaces your identity and signs this device with it, Dirac asks you to verify this device again.
- A recovery with your Recovery Key or passphrase reports success only once this device is verified, and says so when it could not sign this device or could not check its verification. A Recovery Key that holds none of your identity's keys says it could not verify this device, also when your identity changes while it is being used, and the Recovery Key dialog does not show a verified device over a recovery that failed.
- Settings > Devices shows other devices as verified or unverified only while this device is verified, and as verified only when your homeserver's current record of that device is signed by your identity and is, key for key, the record Dirac holds. A device signed in again under the same ID with new keys shows as unverified, with a line that says its keys changed, and Verify checks its new keys. This device's verification shows as being checked until your homeserver has answered about your keys, also right after Dirac starts, and while its answer contradicts this device's keys.
- The shield on your account's picture points to other devices whose verification cannot be checked for two minutes at most; Settings > Devices keeps showing them.
- When you verify another device from this one, the end of the verification says that device is verified only once Settings > Devices shows it verified, and says Dirac could not check it when the check has not settled after 30 seconds or the device has no encryption keys.
- Sign Out at your account's identity provider checks that the device is still signed in before it opens the provider's page, and Sign Out in Settings > Devices stays available when your homeserver cannot say where devices are signed out, for an account that signs in with a password or that the homeserver said has no identity provider; a provider it named keeps its pages.
- A device signed by an identity it never verified, as one that replaced yours, does not ask your other devices for your account's keys until you verify it.
- The Email Notification switch stays visible while Dirac saves and reloads your setting.
- The timeline stays anchored when a slow send appears in the outbox tray.
- The startup screen says "Loading."
- After you verify a new sign-in, messages in the rooms you open are readable as soon as their keys come from your key backup, also with a large backup, while the homeserver asks Dirac to slow down, or after your key backup was replaced, instead of showing "no key on this device" until you reload or open the room again.
- Right after you delete your key backup, changing your Recovery Key works, where it could fail until Dirac was restarted.
- A restore of your key backup goes on where it was when the homeserver briefly fails to answer or a reload or closed window interrupts it, instead of starting over and reading every key again, so the message keys status in the sidebar ends by itself. A restore counts as finished only once the homeserver has sent every key the backup holds; when it sends only part of them, the restore is tried again. An automatic restore does not count as finished when your trust in the device that signed the backup ends during it.
- Restore Backup in Settings > Devices no longer waits forever when you press it just as Dirac checks the backup by itself.
- When some message keys could not be backed up, Dirac tries again by itself after a few seconds, then less often, until they are; Settings > Devices says so until then, also when you open it later.
- On desktop and Android, a message key that your key backup once filed under the wrong room no longer keeps a corrected copy from being restored.
- The notification sound plays only for a message or invitation that arrives while Dirac is open, once, and not for messages that were already there when Dirac starts, reloads or opens an account.
- A new message in a room you just joined can notify you even when the sender's server clock is off. Older messages in rooms that load at sign-in stay quiet.
- Messages and invitations for your other signed-in accounts can notify you while you use Dirac. Clicking a notification opens its account.
- If your device refuses a notification banner or sound, Dirac can try it again if the message is delivered again.
- In a browser, a new message shows one notification and plays one sound across open tabs, also when notification history cannot be saved. Notification history stays consistent across tabs and keeps a full day of deliveries for busy accounts.
- A waiting notification stays quiet if you read through its message on another device or leave the room before it can appear, including mentions added by an edit.

## [v2.0.0-alpha.1] - 2026-12-06

### Added

- Settings > About shows the build’s short commit hash next to the version and links to the commit on GitHub.
- After resetting device verification, "Not Now" leaves the new Recovery Key waiting: Settings > Devices offers to finish setting up recovery, and shows the same key in another window while Dirac stays open. "Discard the New Key" keeps your old Recovery Key working for your old key backup only. Before you reset, and again before you save the new key, Dirac says that the old key stops working and that messages whose keys could not be carried over may be unreadable on new devices.
- Start or join a call with the phone button in a room or direct chat. The phone button shows how many devices have joined. The room list shows who is in the call. Use Chat to show the conversation alongside the call. A person using two devices appears twice and has no speaking outline. Rooms you create let all members join calls. Elsewhere, the button tells you if you lack permission. If adding a new room to a space or setting up its call permissions fails, you can retry either action from the dialog or later from the lobby or room.
- Hang Up ends a call within four seconds. Reconnect starts a new call with your microphone and camera choices. Calls can still connect to older call servers. A participant whose server refuses the connection shows as “Waiting for media…” The experimental “Matrix 2.0” call setting has been removed.
- The desktop and Android apps let an open call use the microphone, camera and supported screen sharing. An open verification scanner can also use the camera. Your system may ask for permission. Hang Up ends access. Screen sharing is offered on macOS 26 and later through the system picker. A picker choice after you hang up shares nothing. Android and browsers without screen-sharing support hide the Share button. On Windows, Dirac turns off call media access if it cannot enforce these permissions.
- A call in a direct chat rings the other person: a card with the caller shows in every window, with a ringtone (when notification sounds are on) and a system notification in one of them, and answers with voice or video or declines. Declining stops the ringing on your other Dirac devices and ends the caller's call. A ring stops when the call it is for ends, when the chat stops being a direct chat with the caller alone, and as soon as you join from any of your devices, also if you leave again at once; turning notification sounds off stops a ringtone that plays. Only the other person in a direct chat can ring you, up to three times in ten minutes for that chat; muted rooms and ignored users do not ring. Where the room's permissions do not let you join its calls, the card says so instead of offering to answer. A ring belongs to the caller's device and call: when the caller hangs up, or starts the call again, the card goes, and a card that has stopped ringing can no longer be answered or declined: answering one just too late opens the room and says that the call has ended. A ring lasts no more than two minutes, and its card closes on time even offline. On Tuwunel and Continuwuity, a call started before you joined the chat may go unannounced. Starting a call while you are in one in another window now says so instead of doing nothing.
- Importing encryption keys from a file says how many new keys it brought.
- With Developer Tools on, View Source on an unreadable encrypted message shows copyable decryption details.
- Verify other users from their profile by comparing emoji, and answer the verification requests they send you, also ones sent in a direct chat. Before, requests from other users went unanswered. A profile shows whether a user is verified and stays up to date, also when either of you resets device verification. The dialog says that a user is verified only once your account vouches for them: if only their device could be verified, for example because this device is not verified itself yet, it says so and what to do.
- If another of your devices answers, cancels or completes a verification request, the dialog reports what happened and lets that device continue. The change can take a moment to appear. If two devices answer at once, you may need to start again. In an encrypted chat, the notice follows a message encrypted by your own device.
- Verify a device, or another user, by scanning a QR code instead of comparing emoji: one side shows a code and the other scans it with its camera. On Android, Dirac asks for the camera only when you scan, and the camera goes off as soon as the scanner closes. On macOS, Dirac says what it needs the camera for when it first asks. A scanned code that does not match stops the verification.
- Settings > Devices can verify one of your other devices: Verify, beside a device that is not verified yet, asks that device alone. It shows once this device is verified itself.
- Settings > Devices can give your recovery a new Recovery Key, which replaces the old key and passphrase once you have saved it. Until you confirm that you saved the new key, or if Dirac closes before you do, your old key keeps working, and a new key is put in place only if it recovers everything the old key did.
- Settings > Devices can delete your message backup from the server: the one the dialog showed you, and nothing if the server's backup changed since, in which case the dialog shows the one there is now for you to confirm again. Your recovery, your Recovery Key and the account's backup setting stay as they are, and this device makes no new backup on its own until you set one up again with Set Up Message Backup. Your other devices may make a new, empty backup when they next start while message backup is on for your account, and the dialog says so.
- Settings > General > Show Presence turns presence off in member lists and profiles: nobody is shown as active or away, and Dirac asks your homeserver nothing about other people's presence. Others still see yours as before.
- The emoji picker offers the emoji added in recent Unicode versions, such as the face with bags under eyes, the fingerprint and the orca. They show as your device's emoji font draws them.
- A few emoji have new, clearer names, such as `:person_walking_facing_right:` and `:family_adult_adult_child:`. Their old names, such as `:person_walking_right:` and `:family_aac:`, still find them in the emoji picker and in the composer.
- Registering on a homeserver that asks for a step Dirac has no form for, such as a code sent to your phone, opens the homeserver's own page for that step instead of saying that registration is not supported.

### Changed

- Quick reactions show four choices, with your most-used reactions first and 👍, ❤️, 😂, and 🎉 filling any open spots.
- The sidebar and Settings > Devices show when this device is verified and its message keys are still loading, and offer recovery if loading stalls or fails.
- Activity-sorted room lists and recent room suggestions follow the latest message they can preview. Reactions leave the order alone, and encrypted messages can move a room up once they can be read.
- When you scroll slightly above the latest message, the timeline still follows new messages. If you scroll farther back while keeping the latest message loaded, new arrivals can still join that view until it reaches 160 rows.
- An automatic read receipt waits for the newest row to be visible. A message arriving at the same moment can also be marked read.
- A late receipt for an older message can temporarily move the read position backward until the next receipt arrives.
- An unread message can count toward its room before it is available in Inbox. Inbox can include up to 500 notifications found on this device alongside the ones from your homeserver.
- When an encrypted message is missing a key, Dirac may show the same explanation while a backup fetches the key or when the key cannot decrypt that message.
- The Devices dashboard and sign-out links from an identity provider must use HTTPS and the same site as the provider’s sign-in service.
- If your acceptance of a verification request fails to send, you may need to cancel and start again.
- With Developer Tools enabled, View Source can show the encrypted original and the sources for edits when the homeserver provides them. Search diagnostics show current progress and retries. Completed search jobs are no longer listed.
- The room’s thread list shows threads already on this device while it asks the homeserver for more.
- `/converttodm` uses the full member list to pick the longest-standing member. It explains when the member list or your direct chats could not be read. Other failed slash commands also report the error.
- Report All for spam invites also works with homeservers that only offer the older room reporting feature.

- When the answer to a message you deleted was lost, your other messages in that room come back in search as soon as the deletion arrives, instead of after up to ten minutes. The deleted message never shows.
- When the encryption identity your homeserver keeps for your account is damaged, Dirac says so on the verification button in the sidebar and in Settings > Devices, and offers Reset instead of asking you to verify this device, which cannot work. Nothing is replaced until you confirm the reset.
- The desktop update prompt points to the full release notes on GitHub in one short line.
- The Android app supports devices that use 16 KB memory pages.

- When your identity is reset on another device, this device stays signed in, says so, and asks to be verified again. An old answer of your homeserver that shows the identity it had before no longer puts that identity back in use here: only verifying this device does.
- Closing the verification dialog no longer cancels the verification: it goes on, and "Verification in Progress" brings the dialog back. Cancel or Decline end it.
- Before a message or a file leaves, Dirac asks your homeserver whether its room is encrypted, unless it already knows. A room this device created encrypted, turned encryption on in, or has ever seen encrypted, and a room that replaces such a room after an upgrade, never gets anything unencrypted from it: a message there waits until the room's encryption is known and then goes encrypted by itself, also after Dirac restarts, and the message says what it is waiting for. If turning on encryption was cut off, Dirac finishes it by itself; if your homeserver refuses, the message says that only a room administrator can turn encryption on, and goes once encryption is on. A message in an unencrypted room goes as before, except in a room you created yourself in the last 15 seconds, whose first message waits up to that long in case the homeserver has not added the room's encryption yet. When the homeserver cannot be asked, the message waits and is tried again by itself. A file that went up unencrypted while its room was still unencrypted is not sent once the room is encrypted: the message says so, and you delete it and attach the file again. Nothing ever asks you to send something unencrypted.
- In a browser window that cannot use private file storage, Dirac still signs in and opens chats. Encrypted search explains why it is unavailable. If the browser blocks the account database too, Dirac explains what storage it needs to start. Signing out revokes access to the browser’s encrypted search index immediately, even when removing its files takes longer.
- The member list and profiles refresh presence while visible. People on screen update within a second or two. In large rooms, filling in people off-screen can take several minutes, including on Synapse. Rows keep their groups while the pointer is over the list. Members on a homeserver without presence show as offline.
- On browsers that support shared workers, a second Dirac tab starts faster and stays in step with the first.
- Your homeserver must support simplified sliding sync. Current versions of Synapse, Tuwunel and Continuwuity do.
- The macOS app requires macOS 13.3 or later.
- With Dirac open in several tabs, a message is announced once, by the tab in front, instead of once per tab.
- Opening a room no longer announces again messages that were already announced or that arrived while Dirac was closed.

- Your most used emoji are shared between your devices that run this version, as before, and the ones you used with 1.9 come along. A device still on 1.9 does not see the emoji you use on this version, so suggestions there fall behind until it is updated too.
- When the desktop or Android app does not trust a homeserver's certificate, the login screen says so, instead of only that the homeserver could not be reached, and so does the banner of an account that can no longer connect for that reason. On Android, a homeserver whose certificate comes from a certificate authority you or your device administrator installed on the device works, once Dirac has been restarted after the installation.
- The desktop and Android apps refuse redirects that would resend a request body to a different address, such as a password at sign-in. On Android, homeserver requests also refuse redirects from HTTPS to HTTP. The sign-in screen explains a refused redirect.
- In the desktop and Android apps, saving a linked picture, such as one in a link preview or a gallery, works also when its website does not allow other sites to fetch it: Dirac downloads it itself once you picked where to save it, so the Save dialog comes first: from any address you could save it from before, a public website or your own network, over a secure connection or plain http, never with your account's credentials, and saves it only if it is a picture of at most 50 MB.
- Single sign-on in the desktop and Android apps happens in your web browser, which hands you back to the app once you are signed in.
- With a proxy set in the desktop app, single sign-on first asks where to sign in, because your web browser does not use Dirac's proxy: in a window inside Dirac, which does, or in your browser anyway. A step your homeserver asks for on a page of its own, such as single sign-on to confirm it is you, offers the same choice. The window inside Dirac opens no pop-ups, downloads nothing, grants no permissions and keeps nothing on your system; where it cannot (Microsoft Edge WebView2 older than version 101, or macOS older than 14), Dirac says so instead of opening it.
- Unread counts are worked out once for all open tabs. A muted room shows nothing, every message in a direct chat counts as a mention, a mention in a room where mentions are turned off is not counted, and replies in a thread count toward their room. After time offline, or when many messages arrive at once, a room shows at once the unread messages it has plus what your homeserver counted beyond them, which count as the room's notification setting says, as in earlier versions (its mentions only where mentions are turned on). On homeservers that count threads apart, such as Synapse, this is done for the room's own messages and for each thread on its own: a mention in a thread you have not opened shows even when the rest of the room is read, and reading one thread takes nothing off another. Unread messages stay counted until you read them, also when older messages are unloaded, and no older messages are loaded to count them. An edit of a message this device does not have counts on its own, as in earlier versions: a mention when both the edit and its new text name you; a keyword only once the message is there, to tell what the edit added. It is judged again when the message arrives, and an edit by someone other than the message's sender then counts nothing. A message that is not decrypted yet counts through your homeserver's count, as in earlier versions, and no longer appears among your notifications until it is decrypted. A room that turns encryption on uses your notification settings for encrypted rooms right away.
- Settings changed in one tab now take effect in Dirac's other open tabs at once, so an older tab can no longer undo them.
- Mark as Read in a room's menu always marks the room read up to its newest event, even when its count shows nothing, as in earlier versions: or up to the newest reply of a thread with something that notifies you, when that reply was sent later, also on a device that has nothing else of the room yet. Opening the room afterwards does not offer to jump back into that thread. A thread whose newest reply is yours counts as read. This also marks the replies in its threads as read, the room stays read on your other devices and after signing in again, and it is done at once, without loading older messages first. Opening a room whose fully-read marker is on a message this device does not have offers to jump to your read receipt instead, as earlier versions did.
- If Mark as Read fails in some rooms, you can retry those rooms from the notice.
- The Notifications page no longer lists a message your homeserver says you have read, or one you have read since it was listed, while the other unread messages of the same room stay; and a room's menu offers Mark as Read exactly when the room list shows the room unread.
- On Windows and Linux, exporting encryption keys always asks where to save the file, as on macOS and Android.
- On desktop and Android, access tokens copied from Developer Tools are marked as sensitive by the app.
- In Developer Tools, copied search diagnostics include the text and filters used to check the match.
- In the message composer, Ctrl+Backspace deletes Chinese, Japanese and Thai text one word at a time, instead of the whole run of text since the last space.
- In the desktop and Android apps, a download is written to disk by the app as it arrives, instead of being held in memory first, and a slow download is no longer cut off after 30 seconds. A file you choose to replace stays as it was if the save fails. When downloads go to your download folder, a file already there is never replaced: the new one gets a number, such as "report (2).pdf".
- In the desktop app on Linux and macOS, a saved Recovery Key or exported encryption keys file can be read only by you, not by other users of the computer.
- Messages and files waiting to send survive a restart for up to seven days. Uploads interrupted by closing Dirac or losing the connection restart from the beginning. Network failures retry automatically with a pause of up to a minute and, if the connection is still down, up to 30 seconds more. The message shows when it will retry. Retry skips the wait. Signing out clears the queue.
- Files you send show in the room with upload progress and a Cancel button. If it is too late to cancel, Dirac says so and offers the usual Delete action after the message is sent.
- Messages of a room arrive in the order you sent them: files go up one at a time, a message with several files posts them one after the other and then its text, and a message you send after a file waits until the file is sent. If a file fails, deleting it lets what follows go.
- Uploads start when you send the message, not while the files are still waiting in the composer.

- Messages wait behind files still being prepared for the same room, including files from another tab once that tab’s send is known. Two sends made at almost the same time in different tabs may arrive in either order. Sends still being prepared resume on restart if they were saved. If a staged send could not be saved, Dirac warns before closing the page or quitting the desktop app from its window, tray, menu or Command-Q, and before restarting for an update or proxy change. A macOS Dock quit or system shutdown skips the warning. While an update installs, Dirac pauses new sends. If it cannot pause in time, it stays open and offers or applies the update at the next start.
- A file too large to keep on this device until it is uploaded (in a browser, over 100 MB) is uploaded straight away, with its progress and a Cancel button above the composer; if Dirac closes before it is up, the upload starts over at the next start, or is lost if the file could not be saved either. An upload cut off by a lost connection or a failing homeserver is tried again by itself, and its card says when.
- A file larger than your homeserver accepts says "Too large for your homeserver" instead of a generic failure, also when it is uploaded straight away.
- Encrypted search now finds words inside unspaced Chinese, Japanese, Korean and Thai text. Dirac starts a new search index after updating. Pick the rooms whose older history you want to search. On the web, a saved choice to keep indexing off carries over. Search settings can show and delete indexed rooms even while indexing is off. Room renames and encryption changes appear in the search settings and filters as they happen.
- Encrypted messages can enter the search index when their keys arrive. Search settings show gaps in a room’s index when messages waited too long for keys and let you fetch the history again. History fetching retries with longer pauses. A homeserver rate limit pauses history fetching across your accounts on that server. Picked rooms can catch up on messages that arrived while indexing was off or unavailable.
- Search hides messages you delete as soon as the homeserver accepts the deletion, and hides messages you cancel before they send. Dirac removes deleted text from the index files and remembers unfinished deletions across restarts. A room can temporarily disappear from search, its filters and Recent Mentions until those deletions finish. If Dirac has to rebuild the index, it keeps your indexing choices. Leaving or forgetting a room removes it from search. If the homeserver does not confirm that a room was forgotten, Dirac retries at the next start unless you rejoin. If the index cannot start, Dirac tells you why the room cannot be forgotten.
- The reaction filter offers custom emoji from the rooms being searched. An unreadable index or one written by a newer version is left on disk, with an option to rebuild it in search settings. On the web, search reports a busy or unresponsive index and retries. After three tries without an answer, it says the index failed. It also finishes an index reset interrupted by a restart. Signing out removes access to that session’s search index while its files are deleted.
- Recent Mentions lists a message that was edited to mention you once, as it reads now, instead of listing the edit on its own. A message that is deleted, edited so it no longer mentions you, or sent by someone you then ignore leaves the list as soon as that happens, also while the menu is open. On opening, the menu shows at once the mentions among the messages this device has already loaded, also offline, and then looks further back. In an encrypted room not picked for indexing it looks through the history as it goes, as it did in v1.9; in one that is, a display name made only of symbols, which the index cannot look up, is found the same way. Automatic scanning stops when the homeserver has nothing more to give, instead of going on asking. While a deletion in a room is still being applied, scanning that room waits for it a few seconds, then says so and starts again once it is done, and a card always shows the message it was read for.
- Jump to Time opens the timeline at the first message you can see from that time. A deleted message, or an event your settings hide, is passed over, and a stretch of the room with nothing to show no longer stops the search early.
- Unpinning a message from Pinned Messages removes only that message. Two unpinned one right after the other are both removed, and a message someone pins again after you unpinned it stays pinned when you unpin another. Each pin in the list shows its own message while the list changes, and pins further down load as you scroll to them, a few at a time.

- In a room that was replaced by a new one, a long message from the upgrade shows its first three lines; point at it to read it all.
- On a homeserver that does not tell Dirac when you are removed from a room, such as Continuwuity, Dirac now asks the homeserver. A room you are kicked or banned from closes as soon as the homeserver stops counting it among your rooms, as quickly as in 1.9, also when it happened while Dirac was closed. Dirac also checks the room you have open half a minute after the last check was answered, and when the homeserver refuses something you do there, and your other rooms 20 seconds after your room list loads and then every five minutes. A room closes only once the homeserver's answers say you are no longer in it; when they do not settle it, the room stays as it is and is asked about again. Nothing is asked while you are offline, and when the homeserver asks Dirac to slow down, it waits as long as asked. On Continuwuity, joining one room as you are removed from another can leave the removed room visible until the next check.
- When someone leaves a room, the timeline names them by the display name they had, instead of the first part of their user ID.
- In the desktop app, the room list can show sooner after you sign in, because Dirac now skips reads on this device that only matter when another program shares its data. With about a hundred rooms on a Tuwunel homeserver it showed in 0.9 seconds instead of 1.3; on Synapse and Continuwuity it shows as fast as before.
- In a browser, the room list loads sooner after sign-in. The first encrypted send is faster on Synapse and Continuwuity in testing. In a very large room on Tuwunel, the first encrypted send can take longer. If Dirac missed part of a room’s history, it starts with a new encryption key before sending again.
- When another copy of the desktop or Android app is already using the same data, Dirac waits up to 10 seconds for it to close, and then says so instead of signing your accounts in beside it. Retry starts it once the other copy has closed.
- On a phone, a message deleted while you edit it ends the edit and says so.
- An edit is saved as it was when you pressed Save. Until it is handed over for sending, Cancel, Escape or leaving the message stops it and nothing is sent; once it is on its way, Cancel waits until it is saved, on the phone and on the desktop. On the phone nothing changes the text while it is being saved, the emoji board included.
- Editing a reply keeps its existing mention of the original author. If Dirac needs to look up that author and the request fails, the edit stays open for another try.
- The composer offers to create a poll, from its button, the add menu and /poll, only in rooms that let you start one, and the poll's Create button turns off when that right is taken away while you write it. In encrypted rooms, permission follows what the room allows you to send encrypted.
- While you type, however slowly, the others are told again every 3.5 seconds, for 4 seconds each time (earlier versions announced 5 seconds, every 5 seconds). When you stop they are told so, also where the homeserver would keep showing you as typing, and a stop that fails during a short outage is sent again. Turning on Hide Activity ends a typing notice and its scheduled renewals.
- Each account keeps its own drafts for the room and each thread, including replies and staged files. Reply in Thread marks the destination in the current composer, including for polls. A text or sticker send the engine refuses stays in the outbox for retry. Canceling a queued message restores its text, formatting and reply together when its original composer is empty.
- Dirac shows a notice when a reaction, resend, or cancellation of a pending message fails.
- On a phone, editing a message keeps the underlying draft and its thread reply intact. Shared text goes into that draft after the edit ends. Back after a sticker sent to a thread returns to the room in one step.
- If a thread reply is slow to send, Dirac keeps the message edit or event view you opened while it was waiting.
- An image keeps compressing when you switch timelines. If Dirac needs your choice, the prompt is there when you return to its draft.
- Inviting someone to an encrypted room whose earlier messages are open to new members sends them the keys to those messages only once the homeserver has taken the invite, only while the homeserver says they are invited or in the room, and only to their devices that they verified themselves and that you have not blocked. If the keys cannot be prepared or sent, or sending stops part way, the invite still goes through and Dirac says so, with Try Again in the invite dialog and in the invited user's profile, for whoever sent the invite. It says to how many of their devices the keys were sent, that there were no keys to share, or why they could not be sent. Before, the invite failed, and the keys could reach someone the homeserver then refused to invite.
- An edit of a message that is still being sent waits until the message is sent. Canceling the edit meanwhile, or deleting the message, stops it, so its new text is not sent.
- Whether links in encrypted rooms get previews is now asked and kept for each account, and the answer holds in search results and the inbox too, which before previewed links from encrypted rooms whenever link previews were on. A room whose encryption Dirac does not know yet shows no previews until it does. Accounts that had answered on this device are asked once more.

### Fixed

- Message dialogs close when you leave their timeline, including a delete confirmation that was about to open.
- Quick attachment sends no longer flash a card above the composer. A pending attachment gets a card after one second, and failures show immediately.
- Settings > About > Clear Cache returns to the current page with drafts and staged files intact. Other tabs stay open, and Dirac explains if it cannot clear the cache.
- Hide Typing & Read Receipts also hides typing indicators in the room list.
- The automatic key backup restore retries after a failure or restart and switches to the new backup if it is replaced during a restore.

- The `/delete` command tells you when it cannot finish reading a room’s history.
- On Continuwuity, looking up your most-used emoji no longer interrupts delivery of encryption keys or verification messages while your device comes back online.
- Received SVGs display as raster previews. Download the attachment to save the original SVG.
- Registration CAPTCHAs open on the homeserver's verification page.
- Registration shows every required policy in your preferred language when available and explains when the homeserver has left a policy unreadable.
- Video link previews run in isolated players, so preview metadata cannot access your Dirac account.
- Queuing a large batch of emoji or sticker images for the local cache takes less time.

- If your homeserver's answer to a reset of device verification is lost, the reset stays open instead of being given up: Dirac keeps checking and puts the new identity in use once your homeserver confirms it. While it checks, no second reset starts, and "Try Again" in Settings > Devices cancels the first reset before starting over. A reset your homeserver never confirms says so, instead of saying that your identity was changed on another device. Only the identity the reset made is offered to finish setting up recovery, not one you recovered or imported since, nor one another setup made; a reset Dirac cannot tie to its identity says it is unconfirmed, and Cancel the Reset then cancels nothing else. If your homeserver later turns out to have taken the reset, even after a long time offline, Dirac uses it and offers to finish setting up recovery.
- If your account has no device verification after sign-in or registration, the sidebar and Settings > Devices offer Set Up. Dirac only sends your password when your homeserver asks for it.
- Delete Message Backup requires a backup this device can read and stops sending keys to it as soon as you confirm, even if the request fails. If setup created a backup but could not save its key, Finish Setting Up Message Backup is still available after you restart.
- Ask Again on a verification you started from a device in Settings > Devices asks that device again, and no other. Ask Again and Try Again act only on the verification the dialog shows: one started in another window meanwhile is not ended or answered. A verification that took too long, or whose cancel could not reach the other side, says so instead of disappearing, and Try Again sends the cancel again. Comparing emoji, and waiting for the other side to confirm, can be canceled. A scanned QR code whose answer could not reach the other device stays taken: every window showing the verification says that the other device was not reached, and Try Again sends the same answer again. An answer from a device you did not ask is ignored.
- Discarding a new Recovery Key that another window saved meanwhile says that it is your Recovery Key now, instead of that it does not work. The dialogs that save or discard a Recovery Key, and Set Up Message Backup, can be closed while they work. Finish Setting Up Recovery no longer makes a new key when it could not read the one waiting: it offers to try again. A reset stopped by signing out no longer says that it happened in another window.
- A verification whose result this device cannot save ends on both devices, saying that nothing was verified, instead of leaving the other device waiting. Try Again after a cancel that could not be sent sends it again, instead of only appearing to succeed. A verification that a reset of your identity overtakes as it finishes, on this device or another, no longer leaves the old identity marked as verified.
- A verification by QR code ends after five minutes, as one comparing emoji does, instead of staying open until its request ends.
- When two devices of the person you asked to verify answer at the same moment, you compare emoji with the one whose answer you see, and the other device can no longer end that verification, also when its answer reaches you later.

- Finish Setting Up Recovery can be closed while it reads the new key again.

- Exporting encryption keys in Settings > Devices no longer stays busy for good. An export that stops getting anywhere is stopped after a minute with "This took too long and was stopped. Try again.", and any other request that gets no answer from Dirac's engine for a minute (longer while you sign in through your browser) fails with a message instead of waiting forever. Two causes of the export never finishing are gone: after a reload, the encryption engine could restart while the key backup or the cross-signing setup was using it, and then wait for them while they waited for it.
- After you sign in, the room list no longer waits while the latest messages of your most recently active rooms load. On some homeservers this held the list back by several seconds, about one sign-in in three.

- Links to messages, including older thread replies and messages in an upgraded room's predecessor, scroll the message into view. Back and Forward restore the selected message within a room.
- Message options appear when a message moves under the pointer, including after scrolling or opening a link.
- On phones, opening the old or replacement room from Settings closes Settings before going to that room.

- Dirac restores each account's last room or event when it starts or when you sign out of another account. Switching accounts keeps unsent drafts and Android shares separate.
- Room links that name the wrong space or tab open in the room's own section.
- Find Rooms only opens a result with Enter if it still matches the current room (`#`), space (`*`) or direct chat (`@`) search.
- If refreshing your display name or avatar fails after a change, Dirac retries automatically.
- On Android, system Back from a restored room opens the room list with the draft intact. Back from the room list puts Dirac in the background. Back also dismisses Find Rooms on wide screens and notices for files Android could not share.
- On Android, system Back returns to the room list after you sign in through a homeserver link and open a room.

- The Devices screen reads the key backup again when its menu opens, so it no longer offers to restore a backup that another device deleted or replaced. While it reads, or if it cannot, it no longer says there is no backup or shows trust warnings from an earlier read.
- Once a device is verified, it asks your other devices for the account's keys again later when it could not right away: when it had asked within the last five minutes, when it could not tell whether your account uses a key backup, or when the request could not be saved. It tries a few times at most, while Dirac stays open and the device stays verified. An answer to a request it replaced by asking again can still be taken, from a device of yours that this device trusts, if it comes within ten minutes of being replaced, also after a restart, for the 16 latest replaced requests. Before, the device went without those keys until it was verified again.
- In the desktop and Android apps, signing in again right after signing out no longer fails now and then with a disk error.
- Signing out while an identity reset waits for your password closes the password prompt and ends the reset.
- A sign-in after one that failed or was interrupted always starts fresh, never on what the earlier one stored. If that cannot be deleted from this device, the account is shown as unfinished, with Try Again.
- Deleting the message that ended a poll opens the poll again at once, unless another end that counts remains, and votes cast after it then count. Before, the poll stayed ended until Dirac was restarted, and other devices could show it open.
- A poll whose votes could not all be loaded from the homeserver says so under its results, instead of showing a count that may be short. Votes that could not be decrypted are counted in once their keys arrive.
- Saving a change to a poll someone has voted in meanwhile is refused with the reason, and the draft stays open.
- Message search finds polls that other apps send in the stable poll format by their question and answers.
- The PDF viewer shows Chinese, Japanese and Korean text in PDFs that do not include their own fonts, draws symbols such as checkmarks with the right shapes, and shows the true colors of JPEG 2000 images.
- The "Sync Across Devices" setting for hidden media now names the rooms where you chose "Block Media", which is what it shares.
- On macOS, saving a file (a download, exported encryption keys, your Recovery Key) always opens the Save dialog. Without it, the file was not saved anywhere.
- A download with a very long name keeps its file extension when the name is shortened.
- On Android, saving a large attachment, such as a long video, no longer closes the app. A picture, PDF or text file too large to preview in the app (over 64 MB) says so, and can still be downloaded.
- On Linux, the desktop app no longer freezes for good when a short video plays to its end and starts over.
- The dialog that shows a new Recovery Key lets you go on only once you have downloaded, copied or shown the key, and says when a download or a copy did not work. In a browser, a download counts once the browser is handed the file, since the page cannot tell whether the browser saved it. In the desktop and Android apps, saving the Recovery Key or a PDF says when the file could not be written, so you can try again.
- Download in the picture viewer saves the picture that was sent. Before, it saved what the viewer showed: for a HEIC picture, the JPEG made from it for display. A HEIC or HEIF picture whose name has no extension is saved as .heic or .heif instead of .bin.
- On Android, a video over 256 MiB says it is too large to play in the app instead of closing the app, and can still be downloaded. Previewing a file no longer downloads all of it first when the homeserver does not say how large it is. Large videos opened together load one after another when they would not fit in memory together, instead of running the phone out of memory.
- In the desktop app on Linux and macOS, a file being saved is written to disk in full before it takes its name, so a crash never leaves a partly written file under that name, and the temporary file such a crash leaves beside it is removed at the next start.
- In the desktop and Android apps, a download that fails says why in the download bar.
- Resetting device verification changes nothing until your homeserver has confirmed it is you, with your password or single sign-on: if you stop at that step, or type a wrong password, your account and this device stay as they were.
- If you close the dialog while device verification is being reset, the reset goes on and the dialog comes back to show your new Recovery Key. A reset started in two windows at once happens only once, and the other window says so.
- When the answers to a verification request you sent cross, for example because two of the other side's devices answered at once, the dialog says that another device may have answered first and offers to ask again. Asking again ends only the verification the dialog showed. A step that could not reach the other side says so and can be tried again, and a QR code that could not be used leaves the scanner open to scan again.
- On a newly signed-in device, encrypted search indexes the messages sent before you signed in only for the rooms you pick in the search settings, as it says. Before, verifying the device within a few seconds also indexed the latest messages of every encrypted room, so what search found depended on how fast you were.
- When your homeserver limits login attempts, the login page says so at once and tells you when to try again, instead of waiting without a word.
- Logging in to an account that is already signed in on this device, for example in a second tab, switches to that account and says so, instead of signing it in a second time.
- Leaving a step of registration or password reset, such as the registration token or the email link, keeps what you typed in the form instead of reloading the page.
- When your homeserver limits registration attempts, the registration page tells you when to try again.
- Registering with single sign-on tells your homeserver that you came to create an account, so it can show its sign-up page instead of its login page.
- Logging out or removing an account that could not delete everything it stored on this device says so and offers to try again, instead of reporting success.
- When your homeserver cannot be told that a signed-out session ended, Dirac says the session may still be listed among your devices, instead of keeping the logout waiting, and tries to end it again each time it starts. In the Android app, a session on a homeserver that does not use a secure connection cannot be ended from the device at all: Dirac does not try, says so once, and you can sign it out from another session.
- A logout or account removal that Dirac was closed in the middle of is finished the next time it starts, and the device is signed out on your homeserver, instead of the account coming back or the device staying signed in.
- A sign-in that Dirac was closed in the middle of, after your homeserver had accepted it, is ended on your homeserver at the next start, instead of leaving behind a device that nobody uses in your session list. A crash or power loss during a sign-in, a logout or a removal no longer loses track of it.
- While Dirac deletes what it stored on this device for an account you signed out, every tab and window says "Signing out…" instead of showing the account. If that stops part way, it says that data is still on this device and offers "Finish signing out", instead of "Try Again". A sign-out that fails before it starts says "Still signed in: signing out failed", and the account goes on working.
- When your homeserver ends a session, Dirac signs it out of this device at once, as version 1.9.3 did, and the login page says why. A session that expired says so and offers to log in again.
- Signing out deletes, in every tab, what you were typing, quoting or had picked to send in that account. Signing in again, also as the same user, starts with empty message boxes.
- Pictures and files load with the session of the account that shows them, never with another account's on the same homeserver, and the browser does not keep them. Signing out deletes the pictures Dirac saved on this device, for every account (they load again when shown).
- A single sign-on that comes back after its login page was used or removed meanwhile signs nothing in, and says to try again.
- A sign-in that fails for a reason the login page has no words of its own for says what went wrong, instead of "Unknown reason". When two tabs sign in with the same login page at the same moment, the second says so and can try again.
- A sign-in whose account fails to start, or is removed while it starts, no longer leaves the login page waiting for good.
- Messages still waiting to be sent from an account that was signed out are deleted from this device in every tab, and at the next start if Dirac was closed first. Signing in again as the same user starts afresh, never from what the earlier sign-in showed.
- Pictures and files of an account that was signed out stop loading at once in every tab, instead of for a few more seconds.
- Signing out at the moment your homeserver renews the session's token no longer leaves the session stored on this device. Dirac keeps trying to end on your homeserver a session it could not, also when the homeserver renewed its token in between, or when its record on this device is damaged.
- When a step of your homeserver's opens a page of its own, such as a CAPTCHA or single sign-on, declining Dirac's question before it opens the page, or a browser that could not be opened, leaves the step offering to open the page again, instead of moving on as if the page had opened.
- The password reset dialog shows which step of your homeserver's questions you are on, instead of always "Step 1/1".
- On browsers with shared workers and Web Locks, an older Dirac tab stops when you open a newer version in another tab and offers to reload.
- In Safari and in the desktop app on Linux and macOS, profile pictures Dirac keeps on your device are no longer downloaded again when they had not been shown for an hour.

- Dirac keeps the keys from a pending device verification reset across restarts. Settings > Devices shows “Checking the reset” until the homeserver confirms the new identity, then offers to finish setting up recovery. If a different identity takes over, Dirac tells you to verify this device again. The old identity’s keys remain available until you save the new Recovery Key.
- Restore Backup fetches every key the backup holds again, also those of rooms you left, after checking that this device's key opens the backup, and then says how many keys it restored, of how many it holds, how many were new or already on this device, and how many could not be read. The backup screen shows again whether the backup's key and signature are trusted. While the keys are being fetched, which takes most of a restore, it says so instead of showing 0%.
- If Recovery cannot be set up after device verification was reset, your old key backup stays until the new one works, and Dirac asks you to set up Recovery for the new identity, also after a restart. Before, the old backup was deleted first, and after a restart Recovery looked set up while it still held the old identity's keys.
- After device verification is reset, your old Recovery Key and key backup go on bringing back your encrypted messages, also on a new device, until you confirm that you saved the new key. Only then does the new key replace the old one: the keys only your old backup held move to the new backup first, and the old backup is deleted only if all of them did and no other device has added keys to it since. Before, the old key and backup were gone before you had seen the new key, together with messages only the old backup could read.
- When another device deletes or replaces your encryption backup, the backup settings show it without a restart, and this device no longer changes your Recovery Key over the new backup.
- Dragging a room to another place in a space's lobby, in a space whose rooms have no order yet, puts it where you dropped it. It sometimes landed after the other rooms.
- Room Access can be changed by anyone the room allows to change who may join it. Before, it depended on who could change the room's history visibility instead.
- "Space Members" in Room Access is worked out from what the homeserver has when you choose it: the spaces the room names as its parents that also list the room or, for a room that names no parent, the space the settings were opened in and the spaces below it that list the room. A parent that is a space you are not in cannot be checked, so it is left out; if none of the named parents is left, the space the settings were opened in and the spaces below it that list the room take their place, as before. After saving, the settings name the spaces whose members can now join. If no space is left at all, access stays as it was and the settings say why. Spaces already allowed by a "Space Members" rule, and entries other apps added, are kept.
- Dragging a room into another space in the lobby first checks, with the homeserver, who may join the room and that you may make every change the move needs. Then it adds the room to the new space; if only members of its spaces may join it, it lets in members of the new space instead of the old one; and only then does it take the room out of the old space. If a step fails, a message where you dropped the room says what was saved and what the homeserver refused, or that a change may have been saved when its answer was lost, and the room is never left out of both spaces. A room whose access cannot be read is not moved; for a room you are not in, who may join it is taken from what its space shows, as the homeserver only shows such a room as it was when you left.
- Changes in a space's lobby (orders, Suggested, Remove and Add Existing) start from what the homeserver has at that moment, so they keep what another admin changed meanwhile and do not bring back a room another admin removed. Remove says when it fails. Add Existing keeps the rooms it could not add selected, so you can try again, and names them.
- When the homeserver asks the lobby to slow down while it saves orders, moves a room or adds existing rooms, it waits at most a minute each time, and no longer waits after the last change.
- A room or space created inside a space always names a server in its link to that space. If the room is created but the space does not take it, the form says so and offers to add it to the space again, instead of leaving it outside the space; if the form was closed meanwhile, the space's lobby does.
- Calls in the desktop app: macOS asks once for the microphone and the camera, with the reason. On Linux the app turns on the microphone, the camera and WebRTC, which the system's web engine leaves off, and where that engine was built without WebRTC, as on Ubuntu, the call button and the call screen say that this system cannot make calls.
- The Android app asks for the microphone when a call needs it, as it does for the camera.
- Voice rooms made in Dirac keep the room's usual admin-only settings: power levels, history visibility, encryption, server ACLs and upgrades stay with admins, where before moderators could change them. Rooms made in Dirac now let every member join calls by changing only that one permission; if that change fails, the room is still made, and Dirac says so and offers to try again.
- On Android, another app can no longer share Dirac's own files, such as your sign-in and encryption keys, into a message: Dirac takes only files that the sharing app itself offers, and names a file it refused.
- On Android, Dirac's data is no longer copied into the phone's backups or onto a new phone, where your sign-in and encryption keys would have made a second device with this one's keys. On a new phone, or after restoring a backup, you sign in again, and settings kept only on the phone and messages still waiting to be sent are not there.
- In the desktop app on Linux and macOS, other users of the computer can no longer read Dirac's desktop settings, which hold your proxy and its password if you set one, also when an earlier version wrote them. The folder in which Dirac now keeps your sign-in and encryption keys can be read only by you as well, unless it is a link to another folder or on a file system that cannot keep it private: then Dirac leaves it as it is and says so in its log.
- Another website can no longer show the Dirac web client inside its own page, where it could trick you into clicking in Dirac without knowing it.
- On Android, sharing a long video from the gallery to Dirac works: a shared file stays on the phone's storage until you send it instead of being loaded into memory, where a video of several hundred megabytes could close the app. One share can bring up to 1 GB.
- On Android, every file of a share that Dirac does not take is named, with the reason, before you pick a room, or instead of the room picker when nothing else is left: larger than 1 GB together, too slow to arrive (30 seconds), too little free space on the phone (Dirac always leaves 100 MB free), or not given by the app that shared it. Such files used to be left out without a word.
- On Android, an app that shares to Dirac and then answers slowly or with an error no longer freezes or closes Dirac.
- On Android, Dirac can no longer be inspected or controlled from a computer over USB debugging. Only test builds can.
- In the desktop and Android apps, a link or page that would take Dirac's window to another site no longer shows that site inside Dirac, where nothing tells you which site it is: Dirac opens it in your browser instead, as it does a link you click, and on the desktop asks first while "Warn Before Opening Links" is on. An embedded video's site is shown only inside its message, never as Dirac's whole window.
- In the desktop app on Windows, every file you save from a message is marked as downloaded from the internet, also when you choose where to save it, so Windows asks before it runs one. Your Recovery Key and exported keys are not marked.
- In the desktop app, a link clicked with Ctrl, Shift or the middle mouse button opens in your browser as a plain click does, asking first while "Warn Before Opening Links" is on. On Windows it used to open in a window of its own, without asking and without an address bar.
- In a browser, Back after signing in skips the login page.
- On Android, the room list, dialogs and bottom sheets keep clear of the status bar, navigation bar and camera cutout, including in landscape. The message field sits flush with the on-screen keyboard when it opens.
- Back after opening a space from a room returns to that room again, instead of to the page before it.
- On a phone, picking a homeserver from the list on the login page no longer leaves the list behind for Back to come back to, even after signing in.
- Signing out opens the login page even if the browser has discarded the earlier login entry. Back and Forward skip the pages your former account had open.
- Browser single sign-on opens the room or message you followed to Dirac. If you cancel single sign-on, signing in with a password still opens Dirac even if the browser discarded an earlier sign-in page. Returning to an open room with browser Back keeps its draft and staged files.

- On Android, Dirac stops syncing half a minute after it goes to the background. It catches up when you open it again, even if it is still finishing the stop.
- The Linux desktop app shows notifications for new messages and invitations, also while its window is hidden in the tray, and follows Dirac's notification setting and sound. Clicking one shows Dirac's window again and opens the corresponding Inbox filter, switching to the account that received it if needed. Whether the window also comes to the front is up to your desktop. A room's notification goes away once you read the room. When the system notification service restarts, Dirac leaves notifications from other apps alone.
- Copying a room's link from its menu tries the browser's older way of copying when the newer one is refused, and says so if neither works, instead of failing silently.
- A copied link to a room without an address includes its routing servers, even when Copy Link is pressed right after the room opens. Both room menus say when those servers could not be found.
- A thread reply sent to someone whose app has no threads answers the thread's last message also when that message cannot be decrypted, instead of an older one.
- When the homeserver refuses to upgrade a room or space, the dialog stays open and screen readers announce the error.
- Accepting an invitation and writing in the room right away no longer fails now and then with "cannot send" while the room briefly shows as an invitation again, and a room you just left no longer comes back as joined; both happened mostly when the homeserver was slow. When what the homeserver syncs disagrees with a join or leave you just made, the room shows what you did while Dirac asks the homeserver, then what the homeserver says, also if you close Dirac before the answer comes or start it while the homeserver cannot be reached. An invitation you declined, or one declined on another device, no longer stays in the list, and a new invitation that comes while you decline or forget the room is no longer lost. On Continuwuity, a room joined before its invitation had shown up no longer turns back into an invitation for good. Declining an invitation the homeserver refuses to let go now says so and keeps the invitation, instead of removing it on this device only.

## [v1.9.3] - 2026-10-02

### Added

- macOS builds, as a universal app.
- The About screen names the publisher, links the privacy policy, and credits Cinny and the libraries Dirac includes.

### Changed

- The desktop app uses a local port of its own, so it runs side by side with Cinny.
- Exported encryption keys are saved as `dirac-keys.txt`.
- Images you send are marked as animated with the standard Matrix field, so other clients can tell too.

### Removed

- Cinny's own space and room are no longer listed among the featured communities on the Explore page.

## [v1.9.2] - 2026-09-29

Stability release: the voter list of a poll opens without crashing, and a failure in one area of the app now stays in that area.

### Added

- A Copy details button on all error screens puts the technical details on the clipboard, ready to paste into a bug report.

### Changed

- A crash no longer swaps the entire client for an error page. It is confined to the area where it happened.
- When a single message cannot be rendered, "Couldn't display this message" appears where it would have been and the rest of the room is unaffected.
- If the room list, the member list, the room header, the composer, the timeline or a whole page crashes, only that area shows an error, with a Try again button. Everything else stays usable, and switching to another room or page retries on its own.
- A dialog that crashes turns into an error dialog that can be closed.
- When a background feature such as message sending crashes, Dirac now says that it has stopped. It remains off until the app is reloaded, where before it would fail without any notice.

### Fixed

- Clicking the vote count next to a poll option, to see who voted, brought down the whole client with the error "Your focus-trap must have at least one container with at least one tabbable node in it at all times". The voter list holds nothing but names, so the dialog had nothing to put keyboard focus on. Versions v1.6.0 to v1.9.1 were affected.
- The same crash is fixed in the other places that could briefly have nothing focusable: the End poll confirmation while the poll is closing, the logout dialog during logout, the invite dialog while an invite is on its way, the menu of a message that is still sending, the Suggest/Remove menu in the lobby, the join rules menu, the lists of mutual rooms and of live call participants, the room version picker, and room mention suggestions.

## [v1.9.1] - 2026-09-27

Hotfix for a crash when editing a message.

### Fixed

- Starting to edit a message while the room's composer was empty crashed the whole client with "Unable to find the path for Slate node". The composer and the in-place message editor were sharing one empty-paragraph object, which the editor library has rejected since it was upgraded in v1.8.0. Each editor now has its own. Versions v1.8.0 and v1.9.0 were affected.

## [v1.9.0] - 2026-09-27

Calls, stickers and encryption: a newer Element Call with visible errors and automatic retries, stickers in replies and threads, support for the shared key backup preference, and several search and timeline improvements.

### Added

- Stickers can be sent as replies and into threads, and a sticker that is a reply is displayed as one.
- Thread summaries show a thumbnail for stickers.
- Call errors are no longer hidden. Element Call's own error page, with the message, technical details, Reconnect and Close, takes the place of the pre-call screen, and both the call view and the status bar mark the call as failed. Close always ends the call, even when Element Call itself is stuck.
- A call that fails to start is retried automatically with a fresh call embed, up to 3 attempts with waits of 1 and 3 seconds. This works around homeservers whose call token service (LiveKit JWT) now and then rejects valid tokens. While retrying, the call view and the status bar say "Couldn't connect - retrying (attempt N of 3)..." next to a Cancel button. When the last attempt fails, the error page offers Retry and Close.
- The key backup preference that Matrix clients share is supported: Dirac records it when you switch backup on, and respects it when another client has switched backup off.
- A message decrypted with keys that were shared with you on invite names the person who shared them and notes that its authenticity cannot be verified. The room history visibility setting now spells out that people invited later can read messages sent under it.
- Search settings have an Index a Room picker for indexing one chosen room on demand. The layout holds still while indexing is in progress.

### Changed

- Element Call is updated to 0.26.0, with the widget API at 1.19.0. The call widget answers transport discovery requests, falling back to the homeserver's well-known data, handles sticky events as well as the new delayed events, and hands Element Call 0.26 precisely the permissions it requests. Whether a server supports calls is also detected from the call transports it advertises.
- A call ends cleanly when Element Call closes, passing through its own "leaving" state. Your microphone and camera choice is kept even if Element Call resets its devices, and a call started with the camera off begins as a voice call.
- Stickers always include mention metadata.
- matrix-js-sdk is updated to 42.4.0 (crypto-wasm 18.9.0). Unread detection follows the SDK's revised read rules.
- Device management links use the account management actions from Matrix v1.18, and fall back to the earlier names on servers that still advertise those.
- A reply you send in a thread shows up there at once, without waiting for the server to send it back, and is not counted twice in the thread's reply count.

### Fixed

- After jumping to an event that was already loaded, the timeline no longer drifts back to the newest messages.

## [v1.8.0] - 2026-09-21

Emoji, media and mentions: reorderable multi-file uploads, one consistent set of rules for hidden media, large emoji previews, suggestions based on real usage, smaller emoji, sticker and avatar uploads, cached avatars, a much faster Recent Mentions, and security updates.

### Added

- Uploads waiting to be sent keep their order and can be rearranged, either by dragging a card or by focusing it and using the arrow keys or its Move up and Move down buttons. Every card shows its place in the send order.
- Once you reveal spoilered or filtered media, the reveal is remembered. A Re-hide action covers it again and leaves the underlying rule as strict as it was.
- A large preview with the emoji's name appears when you hover over an emoji or a reaction on desktop, or hold a finger on it on a touch screen. The custom emoji used in a message can be opened in an Emojis drawer.
- A new "Optimize emojis & stickers" switch shrinks emoji and sticker files before they are uploaded while keeping transparency and animation. Packs uploaded earlier can be processed with an "Optimize existing pack" action, which can be canceled while it runs.
- Emoji and sticker packs can be deleted outright, and the personal pack can be reset. Both ask for confirmation in dialogs that keep keyboard focus inside them, and both are protected against edits made at the same time elsewhere.
- A new "Optimize profile pictures" switch optimizes avatars before upload.
- New controls in Recent Mentions: "Scan more", a toggle for automatic scanning, a line reporting how far into the past the scan has reached, and an "@mentions + names" switch for including mentions of your display name.
- Settings > Notifications > Keywords has a matching mode: whole words, which is the default, or substring.
- On mobile, settings pages can be swiped in both directions. The strip of the previous page that peeks in stays inside the screen's safe area.

### Changed

- Text typed alongside two or more attachments is sent as a separate message after the last file. Before, it became the caption of one of the files, which broke image compaction and put the text between the images in other clients. With a single attachment the text is still its caption.
- On tall windows the upload board grows with the timeline; it used to have a fixed height.
- All hidden media now follows one set of rules. A spoiler set by the poster (on the media itself, or a link placed inside spoiler text), your media filter for a sender, and hides of single items are resolved identically everywhere: in attachments, stickers and link previews, in the message menu, and in the gallery of the image viewer. These places can no longer contradict each other.
- Hiding an item by hand is not offered when a rule already hides it.
- Hidden and gated videos are removed from the page, not just paused, so hidden media can never autoplay. The gallery skips gated items, and reply previews cut out spoilered content.
- In link previews, a link inside a spoiler puts the whole card behind a spoiler chip, while a sender filter holds back only the preview's images and video and still loads its text. After a reveal, Re-hide appears next to the View image chip, and a preview that is hidden again lets go of the image it had loaded.
- Keeping track of hidden media costs less work per message row than before.
- Emoji suggestions are ranked by the emoji you really send and react with, weighted with a 14-day half-life. Clicks in the picker no longer count. This applies to the recent emoji in the picker, the suggestions shown before you type anything, and the reaction shortcuts.
- Emoji usage history syncs between your devices, encrypted with your existing recovery key. It is never stored unencrypted, a newly added device can read it only once its recovery key has been entered, and the older recent-emoji scores written by other clients are ignored.
- Pack actions use the same compact controls as the rest of settings.
- Emoji appear sooner. A custom emoji that is not yet known to be animated or still loads its original first, all pack media is kept in the on-disk cache, and previews in the drawer hold their position while you scroll.
- User and room avatars are cached on the device and are no longer fetched again on every redraw or room switch. The cache is emptied at logout, refreshed when a profile changes, and can fall back between image formats.
- Recent Mentions pages through verified, indexed mentions across the whole history by itself, and looks for name mentions in limited batches.
- Display names set for a specific room are honored in mentions, timeline highlights and notifications, and this keeps working after the timeline resets.
- Indexed search hands control back to the interface while it works, so the app stays responsive even with a very large encrypted history.
- Local notifications, unread badges and mention highlights now reach the same verdict: they match against the text as displayed, check unread receipts in batches, and follow the current inbox notification policy.
- Long-pressing a reaction on mobile opens the same drawer used elsewhere in the mobile interface.
- The routing library is updated to close a protocol-relative open redirect and an open redirect that could lead to script injection. The redirect performed after login made these reachable in the web version.
- The HTML sanitizer that every message passes through is updated for a published advisory, as is the build tool's development server.

### Fixed

- Editing a message immediately after sending it no longer discards your draft or competes with the send. Edits also update the message's mention metadata and notifications.
- Rich X/Twitter embeds also work for links that go through redirect domains.
- A still poster image no longer sits on top of animated stickers and emoji, and AVIF animations and oversized WebP animations load properly.
- Emoji loads that are served from the cache alone, or interrupted by a redraw, are handled correctly.
- In search, choosing the scope works again, mention progress is kept while older history is backfilled, and Unicode search behaves as before.
- The Recent Mentions tab has its layout repaired, and keyboard focus stays contained when switching tabs.
- When jumping to a linked event, an outdated jump no longer drags the timeline back, and retrying or scrolling no longer cancels the load.
- A scroll gesture on a touch screen no longer activates the message under the finger, and the hover toolbar goes away after pointer focus.
- In the composer, the caret holds its place around mentions, a selected mention survives a secondary click, focus stays in the composer after accepting an autocomplete suggestion, the mobile emoji board stays open when you tap a mention or emoji in the composer, and Android autocorrect no longer puts the cursor in the wrong spot.
- Downloaded attachments keep long extensions and extensions containing several dots in their filenames.
- Code blocks are treated as plain text both when displayed and when indexed for search.
- Overlay stacking and navigation problems on mobile are fixed.
- Android release builds were missing the adjustments that resize the view for the on-screen keyboard. They are included again.

## [v1.7.0] - 2026-09-04

Reliability and privacy: sending survives bad connections and restarts, media loading can be controlled per network and per room, single senders' media can be filtered out, notification settings for rooms travel with your account, the desktop app can route its traffic through a proxy, and the timeline and media loading are considerably faster.

### Added

- A message that could not be sent stays in the timeline marked as failed, with actions to retry or delete it. It used to vanish without a word.
- Messages sent while offline wait in a "Waiting for connection..." state and go out by themselves when the connection is back.
- Attachments are sent through an outbox. Queued uploads are listed in a tray along the room's bottom edge, each with its own progress, cancel and retry.
- The outbox is saved, so pending sends survive a crash or a restart of the app. They come back paused for you to resume, and logging out erases them.
- On Android, the Wi-Fi only option relies on what the system reports about metered networks, which keeps media from loading over mobile data and hotspots. A prompt offers the option once, on first run.
- Media auto-load can be set for a single room from the room menu.
- All media from a chosen sender can be hidden. Their images, videos, stickers and link previews appear blurred under a "Filtered" chip, and a tap reveals them.
- A user's media can be hidden or unhidden from the message menu or from their profile.
- Individual media gets a "Hide image" button on hover, and tapping anywhere on a hidden item reveals it. Stickers can be hidden as well.
- A new tabbed "User lists" settings page lists filtered users next to ignored users.
- The list of filtered users can optionally sync between your devices, with a toggle on each device.
- The per-room notification menu (Regular Messages, @mentions & highlights, Suppress @room, Mute Room) is stored with your account and is therefore the same on all your devices. Keywords, sound and the global notification levels stay separate on each device.
- Under Settings > Notifications > Per-Room Overrides, each device has a "Sync Across Devices" switch. With it off, the device keeps room settings of its own, for instance to mute a busy room on mobile only.
- Desktop: an HTTP proxy setting under Desktop > Network routes the app's entire Matrix traffic via a proxy, either HTTP or SOCKS5. It takes effect after a restart, for which there is a Restart Now button, and it can also be set from the login screen.
- Desktop: the proxy applies to the app's web view, to native downloads and to the update check, leaving no route around it.
- Desktop: the tray menu has a "Disable proxy" entry for the case where a broken proxy keeps the interface itself from loading.
- Desktop: a "Disable Calls" switch. Calls use WebRTC, which makes direct connections and may expose your IP address despite an active proxy.
- macOS: proper template icons in the menu bar, with variants for unread messages and mentions. The app leaves the Dock when it is closed to the tray and comes back when reopened.
- Videos in the timeline remember the volume and mute state you last chose on this device, so they no longer all start at full volume.
- Every kind of room state event is described in plain words in the timeline. None are left as a raw or hidden entry.

### Changed

- Focusing the composer already prepares the room's encryption, which removes the delay on the first message sent to an encrypted room.
- The "Disable media auto-load" toggle has become a "Media Auto Load" setting with three choices: always, Wi-Fi only, or never.
- With auto-load off, attachments, stickers, preview images and videos, and hotlinked images each show a View button. The text of a link preview still loads so that you can judge the link.
- Compacted image groups obey the auto-load setting.
- Mute Room now uses the standard Matrix mute rule. Element and other clients show rooms muted in Dirac as muted, Dirac mutes rooms that were muted elsewhere, and the server no longer emails notifications for a muted room.
- Switching notification sync on or off brings up a question: keep the settings stored with the account, or the ones on this device? The account is the default choice, and closing the prompt changes nothing.
- On the first start after updating, a device with room settings that do not match the account's asks one time which of the two to keep, so no settings are dropped silently.
- The sync switch for hidden media asks the same question when it is turned back on. It used to merge the two lists without asking.
- Per-room notification overrides are stored per account and no longer in the settings shared by the whole device. Existing overrides are moved over automatically.
- On desktop, attaching a file takes a single click and polls have a button of their own in the composer. On mobile these actions open in a bottom drawer.
- Android share-to-chat: when several shares arrive, the newest one is used; pending shares that have gone stale expire; and links shared one after another are added to the same draft.
- The back-swipe gesture gives way to content that scrolls sideways, such as image carousels.
- The mobile navigation swipe works in both directions: swiping left on the open channel list slides the timeline back in, mirroring the right swipe that reveals the list. A swipe that Android claims as its own back gesture no longer toggles the navigation too.
- While the channel list is open, a dimmed strip of the timeline remains visible at the right edge, as in Discord. Tap or swipe it to go back to the chat. The dimming tracks your finger during the drag.
- Switching rooms is faster: the first 30 rows are drawn first, message rows and bodies are redrawn less often, and the message cache is saved in the background.
- The hover toolbar, like the sender ID that the Modern layout reveals on hover, now appears without the row being redrawn. Moving the pointer over messages therefore no longer redraws each row or reloads custom emoji in reactions.
- A shared in-memory cache now holds encrypted and authenticated media. When the gallery is opened on an image the timeline is already displaying, the decrypted copy is reused, with no second download or decryption. Message media is held in memory only and is cleared at logout.
- Thumbnails, full-size images and emoji packs each get a pool of their own in that cache. A long scroll through a large emoji pack therefore cannot push the timeline's thumbnails out.
- Custom emoji, stickers and pack icons are additionally cached on disk, so opening the emoji board no longer downloads every pack again. Items load as they come near the visible area and no longer flash a broken-image icon first.
- Timeline images are decoded asynchronously, so large photos do not make scrolling stutter.
- Key backup is restored once for each backup version. Before, every start restored it again, and large accounts re-imported thousands of keys they already had.
- Console logging from the Matrix SDK is limited to warnings and above, and the per-key warnings about already having a better key version are dropped. Busy sessions are noticeably lighter as a result. The level can be changed with the `dirac_log_level` entry in the browser's local storage.

### Fixed

- Changing the auto-load setting while rooms were still syncing could leave some media only half held back.
- The call embed leaked an event listener, and thread and member updates caused more redraws than needed.
- Your access token is no longer sent to image hosts run by third parties when link previews load, and a preview that fails to load no longer breaks its card.
- Zooming with the mouse wheel in the image viewer no longer produces a stream of browser warnings.

### Removed

- The menu that opened when hovering or long-pressing the composer's "+" button.

## [v1.6.0] - 2026-08-03

A feature release. Polls were rewritten, media can carry captions, HEIC photos are supported, the taskbar and the favicon show unread badges, and media can be hidden locally. Mobile sharing and the poll interface received fixes.

### Added

- Text typed together with an attached image or video is sent as a caption on that media message.
- Captions of media that has already been sent can be edited.
- The image viewer lists the filename as Name and shows the caption separately.
- HEIC and HEIF uploads, the usual format of iPhone photos, are converted to JPEG when sent so that every recipient can open them.
- Received HEIC media is decoded so that both the timeline and the viewer can show it.
- Unread and mention indicators appear on the desktop taskbar, dock and tray badge, and as a dot on the favicon in the web version.
- Images, videos, embedded images and link previews that you would rather not see can be hidden locally.
- Link previews can be collapsed. The collapse button is smaller and no longer sits on top of text.
- A YouTube embed starts at the time given by the link's `t=` or `start=` parameter.

### Changed

- Polls are rebuilt on the Matrix SDK's poll event model. Results update live as votes arrive, and a closed poll is shown as a clearly marked closed card.
- Creating a poll has a new interface, which also corrects the dialog's size, the width of the option inputs, content spilling into the footer, and the padding of the fields.
- On phones the share picker is a full-screen page in the style of the settings pages.

### Fixed

- Sharing to Dirac on Android was unreliable when the app was already running in the background.
- The message editor no longer closes at the moment the local copy of a message is replaced by the real event.
- Spoiler markup appeared as raw text in the composer's reply preview.
- The button label on the HEIC upload card wrapped outside its chip.

## [v1.5.5] - 2026-06-28

Rebuild of v1.5.4 with no user-visible changes.

## [v1.5.4] - 2026-06-28

Rebuild of v1.5.3 with no user-visible changes.

## [v1.5.3] - 2026-06-28

Bug fixes and polish for media downloads, the composer and the mobile interface, plus a fix for the Linux AppImage crashing at launch.

### Added

- The image viewer can be navigated with the arrow keys.

### Changed

- The fallback scan that Recent Mentions uses where encrypted search indexing is unavailable became more thorough and dependable. It keeps scanning over a larger window until it finds something, scans contiguously and repairs gaps without a manual refresh, misses fewer recent encrypted mentions, and reports how deep it has scanned in a clearer readout that fits the mobile drawer.
- The Avatar Following Indicator is switched on by default.
- `/myroomavatar` without an address now sets your avatar in the room back to your account avatar, and the command reports its result in a toast.
- On mobile, the unverified-device icon opens settings full-screen.
- The React Query developer panel is hidden on phones and tablets.

### Fixed

- Media hosted on another origin downloads reliably on desktop and Android. These downloads now go through the app's native HTTP client, which is not subject to the web view's cross-origin restrictions.
- In the web version, downloading a linked image from another origin no longer fails, and a download always saves a file where it would sometimes open the image in a new tab.
- Downloading a preview made of several photos saves each photo. It used to fail because the combined mosaic image cannot be fetched.
- Picking an emoji from the emoji board crashed the composer in the desktop web version.
- Emoji and mention autocomplete stopped working on every line of the composer except the first.
- On mobile, Delete Message opened behind the menu drawer.
- On Android, the margin for the status bar disappeared whenever a drawer opened.
- A two-finger tap on mobile slid the timeline closed.
- Linux: the AppImage crashed at launch because of a GLib mismatch in the tray indicator library.

## [v1.5.2] - 2026-06-21

Rebuild of v1.5.1 with no user-visible changes.

## [v1.5.1] - 2026-06-21

Rebuild of v1.5.0 with no user-visible changes.

## [v1.5.0] - 2026-06-21

With this release the Android app is ready for daily use. Most of the work went into polishing the Android interface, and other apps can now share images and files to Dirac on Android. Dirac can also compress images before upload, show Recent Mentions even where encrypted search indexing is not supported, and handles downloads better on every platform.

### Added

- Android: Share to Dirac. Images and files can be shared from other apps directly into a room chosen in a room picker.
- Android: settings open full-screen, with pages that slide in and back navigation.
- Android: messages are edited inline in the main composer, as in Discord.
- Android: an inline emoji board swaps places with the keyboard and does not close between picks.
- Android: attachments open in fullscreen viewers.
- Before uploading images, Dirac offers to compress them, which reduces upload size on slow or metered connections.
- Recent Mentions is available on devices that cannot do encrypted search indexing. There it falls back to a live scan whose results are cached in memory.
- Downloads on all platforms show progress and use predictable filenames. Desktop adds a picker for the save location, and Android downloads files natively.
- In encrypted rooms, Dirac asks once before it fetches link previews.
- Desktop: only one instance of the app can run at a time, which prevents duplicate background processes.

### Changed

- Android: context menus, reaction lists and read receipts open as native-style bottom-sheet drawers.
- Android: a lone link preview is drawn as a fitted block. It used to be a carousel with a single item.
- Android: the back gesture and the three-dot navigation consistently lead back to the room list.
- Location metadata (EXIF GPS) is always removed from uploaded images, compressed or not.
- On start, the app returns to the place you last visited. It used to open Home every time.
- The Matrix device name is chosen per platform and ends in a random suffix that tells instances apart.

### Fixed

- Android: many touch and keyboard problems, among them the timeline losing its pinned position when the view resizes, scrolls being mistaken for taps, keyboard focus handling in drawers, and text selection.
- An image could appear twice in a compacted message group at the moment its local copy was replaced by the sent message.

## [v1.4.7] - 2026-06-19

Adds Android support and richer X/Twitter link previews. It also carries the link handling changes listed under v1.4.6.

### Added

- Android: the first release that comes with an Android APK (arm64), offered as a direct download.
- X link previews show the content and media of quoted tweets, as well as translations.
- Tweet previews show the date and time of the post and its engagement figures.
- Reply previews support spoilers.

### Changed

- fxTwitter is now the main source for X/Twitter link previews, which gives richer cards.

### Fixed

- Images downloaded from previews no longer get garbled filenames without an extension.

## [v1.4.6] - 2026-04-17

### Changed

- `matrix.to` links are handled better, including links that point at messages inside threads.
- A linked message is easier to keep in view while older history loads around it.

### Fixed

- Scrolling to a specific message behaves correctly again.

## [v1.4.5] - 2026-04-17

### Added

- Desktop: a confirmation dialog appears before an external link is opened in the browser. It can be switched off.

### Fixed

- Desktop: clicking an @mention opened it as a `matrix.to` link.

## [v1.4.4] - 2026-04-14

Rebuild of v1.4.3 with no user-visible changes.

## [v1.4.3] - 2026-04-14

Rebuild of v1.4.2 that restores the Linux packages, which could not be produced after the external link opener brought in a new runtime dependency. No other user-visible changes.

## [v1.4.2] - 2026-04-14

External link handling in the desktop app, together with the latest fixes to the bundled web client.

### Added

- Call rooms show avatar badges for the users who are currently in the call.

### Fixed

- Desktop: external links open again. Safe external links are handed to the system browser, and the remaining edge cases in link opening are fixed.
- The counter of users in a room's live call shows the right number.

## [v1.4.1] - 2026-04-11

Rebuild of v1.4.0 with no user-visible changes.

## [v1.4.0] - 2026-04-11

A desktop shell release: Dirac moves to Tauri 2 and gains real tray support, including minimize to tray.

### Added

- Desktop: a tray icon with a menu to show, hide and quit the app.
- Desktop: a new Desktop page in settings, containing a `Close to Tray` toggle.

### Changed

- The desktop app is migrated from Tauri 1 to Tauri 2.
- Branding is consistent between the desktop app and the web client's metadata.

### Fixed

- `Scroll to latest` in room timelines is more dependable.
- A call embed that stalls or fails while starting is reset automatically, so the interface is no longer left stuck.

## [v1.3.0] - 2026-03-30

Two major features: animated thumbnails for GIFs and other animated images, and call rooms with voice calls, video calls and screen sharing through Element Call.

### Added

- Matrix call rooms, with Element Call integrated for calls inside them.
- Voice rooms can be added to spaces. Creating a room now includes selectors for room type and room access, which is how call rooms are created.
- User avatars are shown inside the call interface. Element Call normally leaves them out when it runs as an embedded widget, so Dirac patches it.
- Animated thumbnails are generated for animated images in a background worker, using a WebAssembly build of `libwebp`.
- A default power-level override for message permissions at the space level, and permissions for managing emoji and stickers in room and space settings.
- One more public room directory server in the list offered when exploring rooms.
- A `YYYY-MM-DD` option among the date formats.
- Code blocks display their filename.

### Changed

- The rules for when a thumbnail is used and when the original image is shown in its place were refined. For example, an original animated image now serves as the fallback only if it is low resolution.
- Clickable images show a pointer cursor.
- SSO origins are validated more strictly.
- The link detection library was updated.
- Apart from its version number, the desktop shell is the same as in the previous release.

### Fixed

- Automatic scrolling in encrypted rooms keeps up as images finish loading.
- Unread and read-receipt handling is hardened, giving fewer wrong unread markers. Unread dots that would not go away are fixed, as are needless jumps to the unread position when returning to a room.
- Room aliases in `matrix.to` links resolve correctly.
- A malformed location URI no longer crashes the app.
- Dirac no longer alters the Matrix SDK's own data in place when saving state.

## [v1.2.3] - 2026-03-29

Rebuild of v1.2.2 with one visible change.

### Changed

- The configured app name is used on the welcome screen and for email notifications, and the sign-in page footer shows the app's own version number in place of links inherited from upstream.

## [v1.2.2] - 2026-03-28

Emergency desktop hotfix for the broken automatic update to v1.2.1. Features are otherwise the same as in v1.2.1.

### Fixed

- Desktop: the service worker is started again. Running without it was not an option, because the desktop app depends on it to load authenticated Matrix media.
- Desktop: the app registers the service worker file that the build really produces. It had been pointing at a file that did not exist.
- The service worker once more intercepts only Matrix media requests and leaves the desktop app's own locally served pages alone.

## [v1.2.1] - 2026-03-28

Rebuild of v1.2.0 with no user-visible changes.

## [v1.2.0] - 2026-03-28

A large release built around encrypted message search, a much more capable image viewer, pinned rooms, reworked notifications and encryption recovery.

### Added

- Encrypted message search. Messages in encrypted rooms are indexed locally and reliably, with continuous backfill of older history, handling of gaps in what has been fetched, reconciliation of the index with the room, and a check that the browser provides the storage (OPFS) the index needs.
- Searching many encrypted rooms at once is efficient and pages through results with a cursor. Encrypted and unencrypted rooms are searched by clearly separate paths.
- More search filters: audio and other media, before and after dates, rooms, link domains, reactions and mentioned users. More message types are covered as well.
- Search results show reaction summaries, placeholders for files and result counters, have redesigned buttons and icons, and open the matching message or thread more dependably.
- Search has its own section in settings, a per-room screen for managing the search index, a shortcut to search indexing in the room header, and clearer controls for resetting or deleting an index.
- The image viewer gains a gallery for each message, a horizontal strip of thumbnails, redesigned previous and next controls and better centering. Replies can target one specific image, and the viewer stays open more reliably.
- Image metadata can be inspected: generation metadata with improved parsing for ComfyUI and A1111, character card metadata, buttons that copy the text, and a more readable layout.
- Thumbnails are generated for images, and by default the timeline uses a thumbnail when one is available.
- New image display options: whether images are shrunk or cropped to fit by default, an optional switch of fit while hovering, and a choice between wrapping rows and a carousel for compacted image groups. Loading spinners show up less often.
- Tweet and X previews have better text, counters for replies, views, reposts and comments, GIF support, and a control to collapse long text again.
- Rooms can be pinned and reordered by drag and drop. Pinned rooms and muted rooms behave independently of the main room section.
- Recent Mentions for rooms, with entry points in the room interface and scans for plain-text mentions that run in limited batches.
- Recovery flows for encryption.
- The member list groups members by presence, shows a count for each group and presence icons, and dims offline members.
- An option for round avatars, including a round-avatar view of who is following the conversation.
- Message settings have a settings tab of their own.

### Changed

- The policy that decides room notifications, and their delivery, was reworked. A change to a room's notification setting takes effect immediately.
- Notification preferences and the notification menu have improved controls and layout. Fetching of highlights, the first load of notifications, and the visuals when notifications update are better too.
- In the room list the whole room button is clickable, mention-only channels handle unread state better, and the navigation structure is tidier.
- Device verification is handled better, and decryption failures and other encryption states show the actual error.
- Twitter-style emoji are the default.
- In the search reaction filter, several emoji can be selected at once, custom emoji show their media ID and how often they are used, and Unicode emoji are displayed more clearly.
- Wording was clarified across several settings and actions. Where the old flow only gave instructions, there is now a button that performs the action directly.
- matrix-js-sdk is updated from 40.2.0 to 41.2.0.

### Fixed

- Search: redundant indexing, the full-text index drifting out of step, hidden text being indexed, wrong URL extraction, empty results after a refresh, `DataCloneError` failures in the index worker, and WebAssembly asset path problems.
- Image viewer and media: trouble reopening the viewer, clicks passing through when switching images quickly, scrollbar styling, sticker animation and thumbnails, and the handling of richer metadata in the timeline and the viewer.
- Notifications: server-side notifications that got stuck, false unread markers that would not clear, mention notifications arriving late, and notification sounds playing more than once.
- The service worker keeps its session state, which makes emoji and profile pictures load reliably.
- Temporary safeguards were added for web crypto and WebAssembly startup problems seen in real sessions. Recovery, for example, now explains when the browser context is not secure.
- The splash screen shows a custom configured app name correctly.

## [v1.1.4] - 2026-02-25

### Fixed

- Windows: update information for the built-in updater now includes Windows builds. It could previously be published with Linux builds only. Windows continues to be distributed solely as the NSIS (EXE) installer.
- The About page shows the app's own version number.

## [v1.1.3] - 2026-02-25

### Added

- A built-in updater in the desktop app.
- First-class support for threads.
- Image message compaction, experimental and switchable in settings. Consecutive messages from one user that contain image attachments and no text are drawn as a single compact message. Each one can still be handled separately, for example for reactions and replies.
- A message menu item that copies the text of the message.
- A message menu item that downloads the message's image attachment.
- A message menu item that shows or hides deleted and edited text in that message, and a global setting for whether such text is visible by default.
- Videos shorter than 5 minutes loop automatically.
- Videos of 15 seconds or less play automatically, muted, when automatic media fetching is on.
- The display name of the web app can be configured.

### Changed

- Link previews received numerous improvements.
- Zooming in the image viewer by scrolling, dragging and clicking is far easier to use.
- Polls have a minimum width.
- The Matrix SDK is updated to the latest stable version.
- Windows: the app is distributed only as an NSIS (EXE) installer. Anyone who installed from the MSI can switch by running the EXE installer once, and user data is kept.

### Removed

- The MSI installer for Windows.

## [v1.1.0] - 2026-02-24

First tagged release. The features it shipped are described under v1.1.3.
