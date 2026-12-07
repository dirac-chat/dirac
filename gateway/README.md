# Push gateway

`push.dirac.chat` is the Matrix push gateway for the Android app. It is a Cloudflare Worker (`push.dirac.chat/`) that takes push notifications from homeservers at `POST /_matrix/push/v1/notify` and hands them to Firebase Cloud Messaging (FCM), which wakes the app. Both Android app IDs, `chat.dirac` and `chat.dirac.dev`, use the same Firebase project and the same gateway.

## What it forwards

For each device in a notify request, FCM receives only the account tag the app registered with its pusher, the room ID, the event ID and the unread count. The message body, the sender, the event type and everything else a homeserver sends are dropped, even when a homeserver ignores `event_id_only`. A `prio: low` event is sent with Android's normal priority, anything else with high priority.

An event waits in FCM for up to 24 hours for an offline phone. A count-only push with an unread count of zero clears the account's notifications and expires after ten minutes; a count-only push with a positive count is acknowledged and dropped. If FCM fails transiently (a network error, a timeout, a quota error or an HTTP 5xx), the Worker tries that device once more after one second. A request can list up to 24 devices, so the OAuth call and two attempts per device stay within the Workers Free subrequest limit.

## What it answers the homeserver

| Case | Answer |
| --- | --- |
| Every device was sent, or failed permanently | HTTP 200 with `rejected` listing only the tokens FCM confirmed as unregistered. Device entries with an unknown app ID, a missing token or tag, or an oversized payload are skipped. A permanent FCM failure such as a bad argument or a sender mismatch never rejects a token. |
| FCM accepted at least one send, and a transient failure persists for another device | HTTP 200 with the confirmed unregistered tokens in `rejected`, so the homeserver does not repeat sends FCM already accepted. |
| FCM accepted no send, and a transient failure persists | HTTP 502, so the homeserver retries. |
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

The gateway's address is public and every homeserver is a legitimate caller, so it cannot ask for credentials. It protects itself in two layers.

### In the Worker

These are part of the Worker and always in force:

- Only `POST /_matrix/push/v1/notify` is served. Any other path gets 404 and any other method 405, before the Worker reads the body, consults a limiter, calls Google or logs anything.
- Each connecting address may make 600 requests a minute (`ADDRESS_LIMITER` in `wrangler.jsonc`). Over that, the Worker answers 429 without reading the body. Callers are homeservers, and each has its own address, so one caller cannot use up another's budget.
- Each device may receive 120 pushes a minute, whichever addresses they come from (`PUSHKEY_LIMITER`). The limiter is keyed by a SHA-256 hash of the device token, never by the token. If any device in a request is over its limit, the Worker answers 429 and sends nothing, so the homeserver's retry repeats no delivery.
- Bodies over 64 KiB are refused while they are read, and malformed requests before any call to Google.

The limiters are Cloudflare's Workers Rate Limiting bindings. Their counts are approximate, kept separately in each Cloudflare location and shared between instances only eventually, so they stop floods rather than enforce exact numbers. If a limiter is unavailable, the Worker serves the request: a fault in the protection must not stop notifications.

Synapse treats a 429 like any other failed push. It does not read `Retry-After`. It retries that pusher after one second, doubling the wait up to an hour, holds the pusher's later notifications behind the failed one, and drops a notification only after it has failed for a day. A 429 therefore delays every notification of the affected pusher, which is why the limits sit far above what a phone or a homeserver normally sends. A homeserver with many Dirac users may need a higher address limit one day.

What the Worker cannot do: every request that reaches it counts toward the account's daily Workers request allowance (100,000 on the Free plan, shared by every Worker of the account), refused ones included. Only the edge rules below keep a flood from reaching the Worker at all.

### Edge rules

Before each deployment the workflow tries to apply two Cloudflare rules to the `dirac.chat` zone, keeping every other rule of the zone in place:

- A custom WAF rule blocks anything other than `POST /_matrix/push/v1/notify` on `push.dirac.chat`.
- A rate limiting rule blocks one address at one Cloudflare data center for ten seconds after 60 notify requests in ten seconds. On the Free plan this rule can match the path but not the host or the method, so it covers the notify path across the zone.

Requests these rules block never reach the Worker and do not count against its daily allowance. Applying them needs the Zone WAF Edit permission on the Cloudflare token. Without it, or if the plan has no free slot for a rule, the step fails, the run shows a warning, and the Worker is deployed anyway with only its own protection.

## Deployment

The Push gateway workflow (`.github/workflows/gateway.yml`) runs the tests and a Wrangler dry run with a fixture secret, which also checks that both rate limiters are bound, on every pull request and push to `master` that touches `gateway/`. On `master` it then applies the edge rules where the token allows it and deploys the Worker. A pull request never deploys and never sees a secret.

Run the tests locally with `node --test gateway/push.dirac.chat/*.test.mjs` (they are also part of `npm test`). They use fake OAuth, FCM and Cloudflare services.

## Secrets

The deployment uses three repository secrets:

- `CLOUDFLARE_API_TOKEN`: the token needs Workers Scripts Edit and Workers Routes Edit for the Worker and its custom domain. The edge rules also need Zone Read and Zone WAF Edit on `dirac.chat`; if Cloudflare refuses them, the run's error names the missing permission and the Worker is deployed without them.
- `CLOUDFLARE_ACCOUNT_ID`.
- `FCM_SERVICE_ACCOUNT_JSON`: the key of a dedicated service account for the gateway. Enable the Firebase Cloud Messaging API (v1) in the Android app's Firebase project, create a service account that has only the Firebase Cloud Messaging API Admin role (`roles/firebasecloudmessaging.admin`, which includes `cloudmessaging.messages.create`), and store a JSON key for that account. Keep the project's default Firebase Admin SDK key out of the workflow: it has admin rights over the whole project. The workflow installs the key as an encrypted Worker secret of the same name. Until this secret exists, the deploy job fails with an error saying so.
