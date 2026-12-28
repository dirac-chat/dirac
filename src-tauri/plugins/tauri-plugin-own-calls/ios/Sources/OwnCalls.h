// What the backend and the plugin in Rust offer the Swift part
// (backend/host-tauri/src/own_call_ios.rs, ../../src/ios.rs). All texts are
// UTF-8 and stay the caller's.
#ifndef DIRAC_OWN_CALLS_H
#define DIRAC_OWN_CALLS_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/// Joins the call of a room; `begin` is the JSON of `own_call::Begin`. The
/// number of the call, under which `DiracOwnCalls` is told.
int64_t dirac_own_call_start(const char *_Nonnull account, const char *_Nonnull room, const char *_Nonnull begin);
void dirac_own_call_connected(int64_t call, uint32_t server);
/// That connection is gone for good: another follows, with another number.
void dirac_own_call_lost(int64_t call, uint32_t server);
void dirac_own_call_hand(int64_t call, bool up);
void dirac_own_call_react(int64_t call, const char *_Nonnull emoji, const char *_Nonnull name);
/// Leaves: `ended` follows.
void dirac_own_call_hang_up(int64_t call);
void dirac_own_call_close(int64_t call);
/// Whether the user is muted: 1 or 0, and less once nobody sends their sound.
/// The system's call screen shows this.
void dirac_own_call_muted(int32_t muted);
/// The call is over, by the user or the others: the system shows it no more.
void dirac_own_call_over(bool by_user);
/// Whether an address, in its four or sixteen bytes, is on the public internet.
bool dirac_own_call_is_public(const uint8_t *_Nonnull address, size_t length);

/// Tells the page's listeners of `event` the JSON `news`.
void dirac_own_call_tell_page(const char *_Nonnull event, const char *_Nonnull news);
/// A line for the app's own log: it names no server, room or person.
void dirac_own_call_log(const char *_Nonnull line);

#endif
