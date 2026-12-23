# Push gateway

`push.dirac.chat` is the Matrix push gateway for the Android app. It is a Cloudflare Worker (`push.dirac.chat/`) that takes push notifications from homeservers at `POST /_matrix/push/v1/notify` and hands them to Firebase Cloud Messaging (FCM), which wakes the app. Both Android app IDs, `chat.dirac` and `chat.dirac.dev`, use the same Firebase project and the same gateway.

## What it forwards

For each device in a notify request, FCM receives only the account tag the app registered with its pusher, the room ID, the event ID and the unread count. The message body, the sender, the event type and everything else a homeserver sends are dropped, even when a homeserver ignores `event_id_only`. An event is sent with high priority, unless it is `prio: low`; a push that shows nothing (`prio: low`, or a count alone) with Android's normal priority.

A verification request goes from device to device, and homeservers send no push for that. The device that asks, where it runs Dirac, therefore calls the gateway itself with `wake: "verification"` in the notification and no room, event or count, for the account's own pushers, which the homeserver lists to it. FCM receives the account tag and `wake`, and expires it after ten minutes; the phone then fetches the request from its homeserver. Once the request ended, the same device calls once more with `prio: "low"`, so that the phones that showed it take their notification down.

What such a call tells the gateway beyond a homeserver's push is the address it comes from, which is the asking device's own: the desktop app's proxy where the user set one, the Dirac server's where the backend runs on one, and the browser's for the web client. The web client sends it without cookies or a referrer, and no page may read the answer. Firefox and Safari also leave out which site it was sent from; Chromium browsers always name the site (`https://app.dirac.chat`, or the address of a web client hosted elsewhere) in `Origin`, which the Worker neither reads nor logs.

The gateway cannot tell who makes the call, and nothing depends on it: the push shows nothing by itself. The phone takes only the tag from it, drops it if no account of its own has that tag (about 120 random bits), and otherwise asks its own homeserver. It notifies only of a request the homeserver then hands it from another device of the same account. Someone who learned both a device token and the tag could make the phone look, a few times a minute (below), and show nothing.

A push waits in FCM for up to 24 hours for an offline phone. A homeserver also pushes the unread count alone when it changes, which happens when a room is read on another device. The app then takes down the notifications of what was read; the push names no room, so the app asks the homeserver itself. With a count of zero it closes everything but what it finds unread. Such a push goes out with normal priority, which Android may hold back while the phone sleeps, and replaces an earlier one of the account that still waits. Synapse and Tuwunel send these pushes, Continuwuity does not; there the app looks when the next message's push wakes it. If FCM fails transiently (a network error, a timeout, a quota error or an HTTP 5xx), the Worker tries that device once more after one second. A request can list up to 24 devices, so the OAuth call and two attempts per device stay within the Workers Free subrequest limit.

## What it answers the homeserver

| Case | Answer |
| --- | --- |
| No device has a remaining transient failure | HTTP 200 with `rejected` listing tokens FCM confirmed as unregistered and string pushkeys from registrations the gateway cannot use because of the app ID, tag, or pushkey. A working registration protects a shared pushkey from rejection based on another registration's fields. An oversized event payload is skipped without removing the registration. Ambiguous FCM errors, including a bad argument or sender mismatch, leave the registration in place. |
| A transient failure persists for any device | HTTP 502, so the homeserver can retry the request. Devices FCM already accepted may receive the event again. The app recognizes the same notification by its event ID. Confirmed unregistered keys are reported on a successful response. |
| The OAuth call to Google failed before any send | HTTP 502, so the homeserver retries. |
| The request is malformed, or lists too many devices | HTTP 400. |
| The body is larger than 64 KiB | HTTP 413. |
| The connecting address, or a device in the request, is over its rate limit | HTTP 429 with `Retry-After: 60`, before anything is sent. |
| Any other path, or another method | HTTP 404 or 405. |

Error answers always have the body `{}`.

## What it logs

The Worker writes one log event, `matrix_push_partial_delivery`, when some sends of a request were delivered and others failed transiently. It holds two counts and nothing else. Workers Logs collects it; invocation logs and traces are off, and the Worker has no `workers.dev` address or preview URLs.

The Worker never logs a request or notification body, a device token, an account tag, a room or event ID, an FCM answer or the service account. Cloudflare itself keeps request metadata (time, path, status, client address) as it does for any site it serves.

## Protection against floods

The gateway's address is public and every homeserver (and every signed-in Dirac) is a legitimate caller, so it cannot ask for credentials. It protects itself in two layers.

### In the Worker

These are part of the Worker and always in force:

- Only `POST /_matrix/push/v1/notify` is served. Any other path gets 404 and any other method 405, before the Worker reads the body, consults a limiter, calls Google or logs anything.
- Each connecting address may make 600 requests a minute (`ADDRESS_LIMITER` in `wrangler.jsonc`). Over that, the Worker answers 429 without reading the body. Callers are homeservers, and each has its own address, so one caller cannot use up another's budget. An IPv6 caller is counted by its /64 network, here and for wakes.
- Each device may receive 120 pushes a minute, whichever addresses they come from (`PUSHKEY_LIMITER`). The limiter is keyed by a SHA-256 hash of the device token, never by the token. If any device in a request is over its limit, the Worker answers 429 and sends nothing, so the homeserver's retry repeats no delivery.
- A wake has budgets of its own, taken instead of the device's: 30 a minute per connecting address (`WAKE_ADDRESS_LIMITER`) and 6 a minute per device (`WAKE_PUSHKEY_LIMITER`). A device over its share is left out and the rest are woken; 429 says that none was. So wakes never use up what a device's messages need.
- Bodies over 64 KiB are refused while they are read, and malformed requests before any call to Google.

The limiters are Cloudflare's Workers Rate Limiting bindings. Their counts are approximate, kept separately in each Cloudflare location and shared between instances only eventually, so they stop floods rather than enforce exact numbers. If a limiter is unavailable, the Worker serves the request: a fault in the protection must not stop notifications.

Synapse treats a 429 like any other failed push. It does not read `Retry-After`. It retries that pusher after one second, doubling the wait up to an hour, holds the pusher's later notifications behind the failed one, and drops a notification only after it has failed for a day. A 429 therefore delays every notification of the affected pusher, which is why the limits sit far above what a phone or a homeserver normally sends. A homeserver with many Dirac users may need a higher address limit one day.

### Daily request allowance

Every request that reaches the Worker uses one of the account's 100,000 daily Workers Free requests, including badge-only requests, denied requests, and homeserver retries. OAuth, FCM sends, and the Worker's own FCM retries are outbound subrequests. Batching devices into one HTTP request would use one daily request, but Synapse sends one request per eligible pusher. Each Android account registers its own pusher, so two accounts on one phone can use two requests for the same event. The Worker can save future requests by rejecting unusable registrations. Forwarding a badge-only request uses no daily request beyond the one the homeserver made: the call to FCM is a subrequest, of which a request with one device makes at most three (the OAuth call, the send and its retry) of the 50 allowed, and FCM itself is free. The homeserver controls how many requests reach the Worker. [Synapse HTTP pusher](https://github.com/element-hq/synapse/blob/develop/synapse/push/httppusher.py) · [Cloudflare Workers limits](https://developers.cloudflare.com/workers/platform/limits/)

With one pusher per device and the whole allowance available, the gateway reaches 100,000 requests in a day at about 1.16 requests per second averaged across all callers. For example, 10 requests per device per day reach the limit at 10,000 devices, 50 at 2,000 devices, 100 at 1,000 devices, and 500 at 200 devices. Count event pushes, badge changes, and retries in the daily rate. While a user reads along on another device, each message can come as two requests, the event and the changed count after the read. Subtract requests used by other Workers on the account and other gateway traffic from the allowance before dividing by requests per device.

Asking the account's phones to verify a new sign-in takes one request, whatever the number of phones up to 24, and one more when it ends before it runs out; an account without an Android device makes none. Nothing retries them. A thousand users who each verify one new sign-in a day add 2,000 requests, 2% of the allowance.

After exhaustion, Cloudflare returns error 1027 until midnight UTC. The Worker cannot forward new pushes during that time. Synapse retries event pushes with backoff and eventually drops an event if delivery keeps failing for a day. Synapse sends badge-only updates on a best-effort basis. Pushes already accepted by FCM can still reach phones. [Cloudflare daily request limit](https://developers.cloudflare.com/workers/platform/limits/#daily-requests) · [Synapse HTTP pusher](https://github.com/element-hq/synapse/blob/develop/synapse/push/httppusher.py)

The gateway stays on the free plan: Dirac takes no paid one for it. If the allowance is outgrown, the gateway moves to another host. What it is and answers is in this folder, and the apps know it by its name alone, so `push.dirac.chat` then points there.

### Edge rules

Before each deployment the workflow applies two Cloudflare rules to the `dirac.chat` zone, keeping every other rule of the zone in place:

- A custom WAF rule blocks anything other than `POST /_matrix/push/v1/notify` on `push.dirac.chat`.
- A rate limiting rule blocks one address at one Cloudflare data center for ten seconds after 60 notify requests in ten seconds. On the Free plan this rule can match the path but not the host or the method, so it covers the notify path across the zone.

Requests these rules block never reach the Worker and do not count against its daily allowance. Applying them needs the Zone WAF Edit permission on the Cloudflare token. Without it, or if the plan has no free slot for a rule, the run fails and nothing is deployed: the Worker that was there stays, and serves on.

## Deployment

The Push gateway workflow (`.github/workflows/gateway.yml`) runs the tests and a Wrangler dry run with a fixture secret, which also checks that the rate limiters are bound, on every pull request and push to `master` that touches `gateway/`. On `master` it then applies the edge rules and, once they are in place, deploys the Worker. A pull request never deploys and never sees a secret.

Run the tests locally with `node --test gateway/push.dirac.chat/*.test.mjs` (they are also part of `npm test`). They use fake OAuth, FCM and Cloudflare services.

## Secrets

The deployment uses three repository secrets:

- `CLOUDFLARE_API_TOKEN`: the token needs Workers Scripts Edit and Workers Routes Edit for the Worker and its custom domain. The edge rules also need Zone Read and Zone WAF Edit on `dirac.chat`; if Cloudflare refuses them, the run fails before the deployment and its error names the missing permission.
- `CLOUDFLARE_ACCOUNT_ID`.
- `FCM_SERVICE_ACCOUNT_JSON`: the key of a dedicated service account for the gateway. Enable the Firebase Cloud Messaging API (v1) in the Android app's Firebase project, create a service account that has only the Firebase Cloud Messaging API Admin role (`roles/firebasecloudmessaging.admin`, which includes `cloudmessaging.messages.create`), and store a JSON key for that account. Keep the project's default Firebase Admin SDK key out of the workflow: it has admin rights over the whole project. The workflow installs the key as an encrypted Worker secret of the same name. Until this secret exists, the deploy job fails with an error saying so.
