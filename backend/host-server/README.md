# The Dirac server

`dirac-server` runs the Dirac backend on a machine of your own and serves the web client to browser tabs. It stays signed in to your accounts and keeps syncing while no tab is open; every tab you open on it is a window onto that one backend. How it works inside, and every setting, is in the "Server" section of `backend/README.md`.

It is meant for one person: whoever has its sign-in secret can use every account on it.

## Running it in Docker

From the root of the repository, with the SDK submodule checked out (`git submodule update --init`):

```sh
docker build -f backend/host-server/Dockerfile -t dirac-server \
  --build-arg GITHUB_SHA="$(git rev-parse HEAD)" .
```

The image holds the server and the built web client. It runs as user 10001 and keeps everything in `/data`.

`compose.yaml` here runs it behind [Caddy](https://caddyserver.com/), which gives it HTTPS; only Caddy is published. Copy `compose.yaml` and `Caddyfile` to a folder of their own and start it with the address or name browsers will use:

```sh
DIRAC_HOST=192.0.2.10 docker compose up -d
```

Then open `https://192.0.2.10:8443`. The server asks for its sign-in secret, which it writes at first start:

```sh
docker compose exec dirac cat /data/sign-in-secret
```

A browser that signed in stays signed in, across restarts and updates, until it signs out (Sign out in the app's settings) or you replace the secret file and restart the server, which signs every browser out. Nothing ends by time. Only what browsers do on their own can drop it: a browser left unused for longer than it keeps any cookie (400 days in Chromium; the cookie is renewed while the browser uses the server), a private window that is closed, or cleared cookies. Five wrong tries from one address still lock that address out for a while.

To update, build the image again from the new sources and run `docker compose up -d`; the data, and every sign-in, stay in its volume.

## TLS

The server itself speaks plain HTTP and refuses it from other machines: a browser gives a page over plain HTTP no calls, notifications or Web Crypto, and the secret and the session cookie would travel in the clear. Put a TLS proxy in front and name it in `DIRAC_SERVER_TRUSTED_PROXIES`, so the server believes its `X-Forwarded-Proto` and `X-Forwarded-For`.

- The `Caddyfile` here uses `tls internal`: Caddy makes its own certificate authority and a certificate for `DIRAC_HOST`, an address or a name. Browsers trust it once Caddy's root certificate (`pki/authorities/local/root.crt` in Caddy's data volume) is installed on each device that opens the server.
- With a certificate of your own, replace `tls internal` with `tls cert.pem key.pem` (mounted into the Caddy container).
- For a public name with a certificate from Let's Encrypt, drop `tls internal`, use the name without `:8443` as the site address, and publish ports 80 and 443 instead of 8443: Caddy then gets and renews the certificate itself.
- Any other proxy works the same way: TLS outside, `http://<server>:8787` inside, WebSocket upgrades passed on for `/_dirac/ws`, and `DIRAC_SERVER_ORIGIN` set to the address browsers use if the proxy does not pass on the `Host` header.

## The store key

Without a store key, whoever can read the data folder can read every account's messages. With one, the accounts' stores, their search indexes and their saved sign-ins are encrypted with it. Make one before the first start, since data is never encrypted afterwards:

```sh
docker run --rm --entrypoint sh dirac-server \
  -c 'dirac-server new-store-key /tmp/key >&2 && cat /tmp/key' > store-key
chmod 600 store-key
```

Give it to the server as a file and point `DIRAC_SERVER_STORE_KEY_FILE` at it. In `compose.yaml`, uncomment the `secrets` lines and the variable. The server reads the file as user 10001, so either give the file to that user (`sudo chown 10001 store-key`) or run the server as the file's owner (`user: "1000:1000"` on the `dirac` service, with a data folder that user owns).

Where the key lives decides what it protects against:

- Kept apart from the data (another disk, a folder your backups leave out, a password manager it is copied from at each start), a copy of the data alone reads nothing.
- Kept beside the data, a backup of the folder restores by itself, but whoever gets the backup gets the key too.

Keep a copy of the key: without it the data cannot be read, and every account has to sign in again (encrypted history comes back from the account's key backup).

The data folder records whether its data was made with a key, and which. The server does not start with another key, without the key, or with a key on data made without one, and says which of these it is.
