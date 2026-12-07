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
| Any other path, or another method | HTTP 404 or 405, and Cloudflare blocks these at the edge before they reach the Worker. |

Error answers always have the body `{}`.

## What it logs

The Worker writes one log event, `matrix_push_partial_delivery`, when some sends of a request were delivered and others failed transiently. It holds two counts and nothing else. Workers Logs collects it; invocation logs and traces are off, and the Worker has no `workers.dev` address or preview URLs.

The Worker never logs a request or notification body, a device token, an account tag, a room or event ID, an FCM answer or the service account. Cloudflare itself keeps request metadata (time, path, status, client address) as it does for any site it serves.

## Edge rules

Before each deployment the workflow applies two Cloudflare rules to the `dirac.chat` zone, keeping every other rule of the zone in place:

- A custom WAF rule blocks anything other than `POST /_matrix/push/v1/notify` on `push.dirac.chat`.
- A rate limiting rule blocks one address at one Cloudflare data center for ten seconds after 60 notify requests in ten seconds. On the Free plan this rule can match the path but not the host or the method, so it covers the notify path across the zone.

Blocked requests never reach the Worker and do not count against its daily request limit. If the plan has no free slot for a rule, the deployment stops instead of replacing another rule.

## Deployment

The Push gateway workflow (`.github/workflows/gateway.yml`) runs the tests and a Wrangler dry run with a fixture secret on every pull request and push to `master` that touches `gateway/`. On `master` it then applies the edge rules and deploys the Worker. A pull request never deploys and never sees a secret.

Run the tests locally with `node --test gateway/push.dirac.chat/*.test.mjs` (they are also part of `npm test`). They use fake OAuth, FCM and Cloudflare services.

## Secrets

The deployment uses three repository secrets:

- `CLOUDFLARE_API_TOKEN`: besides what the web deployment needs, the token needs Zone Read and Zone WAF Edit on `dirac.chat`, and Workers Scripts Edit and Workers Routes Edit for the Worker and its custom domain. If Cloudflare refuses the edge rules, the run's error names the missing permission.
- `CLOUDFLARE_ACCOUNT_ID`.
- `FCM_SERVICE_ACCOUNT_JSON`: the key of a dedicated service account for the gateway. Enable the Firebase Cloud Messaging API (v1) in the Android app's Firebase project, create a service account that has only the Firebase Cloud Messaging API Admin role (`roles/firebasecloudmessaging.admin`, which includes `cloudmessaging.messages.create`), and store a JSON key for that account. Keep the project's default Firebase Admin SDK key out of the workflow: it has admin rights over the whole project. The workflow installs the key as an encrypted Worker secret of the same name. Until this secret exists, the deploy job fails with an error saying so.
