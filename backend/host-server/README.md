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

`compose.yaml` here runs it behind [Caddy](https://caddyserver.com/), which gives it HTTPS; only Caddy and the server's call relay (UDP 3478) are published. Copy `compose.yaml` and `Caddyfile` to a folder of their own and start it with the address or name browsers will use:

```sh
DIRAC_HOST=192.0.2.10 docker compose up -d
```

Browsers know a server's cookies by its host alone, whatever the port. Give the Dirac server a host name no other service uses, such as `dirac.example.org`: then its session goes to it and nowhere else. An address works as well where the machine serves nothing else to browsers.

Then open `https://192.0.2.10:8443`. The server asks for its sign-in secret, which it writes at first start:

```sh
docker compose exec dirac cat /data/sign-in-secret
```

A browser that signed in stays signed in, across restarts and updates, until it signs out (Sign out in the app's settings) or you replace the secret file and restart the server, which signs every browser out. Nothing ends by time. Only what browsers do on their own can drop it: a browser left unused for longer than it keeps any cookie (400 days in Chromium; the cookie is renewed while the browser uses the server), a private window that is closed, or cleared cookies. Five wrong tries from one address still lock that address out for a while, never another one; the secret the server made itself, or one of your own of at least 32 characters, is taken even then.

To update, build the image again from the new sources and run `docker compose up -d`; the data, and every sign-in, stay in its volume.

## TLS

The server itself speaks plain HTTP and refuses it from other machines: a browser gives a page over plain HTTP no calls, notifications or Web Crypto, and the secret and the session cookie would travel in the clear. Put a TLS proxy in front and name it in `DIRAC_SERVER_TRUSTED_PROXIES`, so the server believes its `X-Forwarded-Proto` and `X-Forwarded-For`.

- The `Caddyfile` here uses `tls internal`: Caddy makes its own certificate authority and a certificate for `DIRAC_HOST`, an address or a name. Browsers trust it once Caddy's root certificate (`pki/authorities/local/root.crt` in Caddy's data volume) is installed on each device that opens the server.
- With a certificate of your own, replace `tls internal` with `tls cert.pem key.pem` (mounted into the Caddy container).
- For a public name with a certificate from Let's Encrypt, drop `tls internal`, use the name without `:8443` as the site address, and publish ports 80 and 443 instead of 8443: Caddy then gets and renews the certificate itself.
- Any other proxy works the same way: TLS outside, `http://<server>:8787` inside, WebSocket upgrades passed on for `/_dirac/ws`, and `DIRAC_SERVER_ORIGIN` set to the address browsers use if the proxy does not pass on the `Host` header.

The proxy has to tell the server two things with every request:

- `X-Forwarded-Proto`: `https` when the browser came over HTTPS. Without it the server takes the request for plain HTTP.
- `X-Forwarded-For`: the address the browser came from, which wrong tries at the secret count for. Without it every browser counts as one, by the proxy's address.

The server takes the last value of each, over all the lines of that name. So the proxy may put its value in place of what the browser sent, add it at the end of the same line, or add a line of its own after it; it must do one of these with every request, never pass on what came unchanged. Caddy does it by itself. The others are told to:

- nginx: `proxy_set_header X-Forwarded-Proto $scheme;` and `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;` (or `$remote_addr`).
- HAProxy: `option forwardfor` and `http-request set-header X-Forwarded-Proto https`, in a frontend that takes HTTPS only.

With two proxies in a row the last one speaks to the server: have it give the address the first one saw, not the first one's own. Name in `DIRAC_SERVER_TRUSTED_PROXIES` only what is a proxy: with `private`, every machine of your network that reaches the server's port directly is taken at its word.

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

## What a browser contacts

A browser that uses the server never contacts the homeserver: everything an account does, from its sync to its pictures, link previews and downloads, goes from the server to the homeserver. The server's Content Security Policy makes the browser hold to that: a page, frame or worker of the server can connect to the server only, so a part of the client that tried otherwise would be refused by the browser itself. That is the one way the server's pages are sent anything other than what the web client and the desktop app's window are: every page policy comes from one definition, `web/page-policy.json`, whose tests fail when a view is stricter than the window without an entry there, and the server serves the web build's own headers beside it. What a link preview shows from elsewhere on the web loads as it does in the desktop app's window (below). The test suite `web/tests/server-traffic.browser.mjs` records everything a browser opens through a whole session, lists every other host, and fails on the homeserver.

Two things go from the server to hosts that are not the homeserver's. First, when you ask your other devices to verify a sign-in on this server and the account has an Android phone with Dirac, the server asks Dirac's push gateway (`push.dirac.chat`) to wake that phone. The gateway sees the server's address (or its proxy's or VPN's), the phone's push token and a random tag, as it does from the homeserver for every message, and nothing about the browser.

Second, a link to a post or a profile on X (Twitter) shows as a card, as in the desktop and web apps: when a page shows such a link, the server asks FxTwitter (`api.fxtwitter.com`) about that post or profile, and fetches the pictures, avatars and video the card shows from the hosts FxTwitter names for them (`pbs.twimg.com`, `video.twimg.com`, `mosaic.fxtwitter.com`), for a signed-in browser only, and only as far as link previews, hidden media and the media auto-load setting let the page show them. FxTwitter and X see the server's address (or its proxy's or VPN's), the post or profile, and nothing about the browser or the account. For these the page itself contacts only the server. The server builds FxTwitter's address from the post's or profile's name itself and fetches nothing else: pictures and videos only from those hosts, over HTTPS, at public addresses, within a size and a time. With link previews off, nothing is asked. Each such card also tells FxTwitter the language the app is shown in, for a translation of the post. The server asks for no more than 8 posts and 24 pictures or videos at once, at most 8 of those for one browser, and lets go of a video the browser stopped reading (it asks again when the video plays on). The browser keeps what it showed in its own cache for up to a day, also after signing out. A browser too old to say where a request comes from (Safari before 16.4, Firefox before 90) lets another page of the same site, while you are signed in, make the server fetch a post's picture, which that page can neither read nor show. Through `DIRAC_SERVER_PROXY` the proxy makes the connections, but the server still looks up these hosts' names itself first, to refuse a name that leads into its own network: the machine must be able to resolve public names.

These reach other hosts from the browser, as in the desktop app's window:

- What a link preview shows from elsewhere on the web: a page's video (its `og:video`) in the preview's player, and a picture a preview names on another site. A YouTube link shows YouTube's picture of the video, and YouTube's player, from `www.youtube-nocookie.com`, only once you press its play button. Links to posts on X come through the server (below).

- Single sign-on opens the homeserver's sign-in page in the browser, which the sign-in form says: the homeserver and its sign-in provider see the device's address while you sign in, and the homeserver learns the address the browser uses for this server. Signing in with a password goes through the server only.
- A call's audio and video, only if you set `DIRAC_SERVER_CALLS=direct`: they then go from the browser to the call's media server (the SFU), which sees the device's address, as with any web client, and the call view says so in one line. Element Call's requests and signaling still go through the server, and the browser asks no STUN server elsewhere for its address. By default (`relay`) the media goes through the server too (below); with `off` the app makes no calls and says why.
- Links you open, such as a link in a message, a location's map, or the homeserver's account page from Devices, open in the browser like any link.

## Calls through the server

Calls go through the server by default (`DIRAC_SERVER_CALLS=relay`), so browsers must reach its call relay on UDP port 3478: publish it beside Caddy's port, as `compose.yaml` does. Unless calls are `off`, the server puts a script of its own first in Element Call's frame, and the frame's Content Security Policy lets it connect to the server only:

- Element Call's requests to the call service (the JWT service), to the homeserver's call endpoints and to the call's media server (the SFU), and the SFU's signaling WebSocket, go to the server, which sends them on from its own address. It passes only what a call needs: token requests, the account's own homeserver's call endpoints, and the SFU a token answer named.

With calls `relay`, the default, a call reaches nothing but the server from the browser, its media included:

- The call's audio and video go through a TURN relay built into the server: the browser may use no other route (`iceTransportPolicy: relay`) and sends its media to the server only, which sends it on to the SFU. Each browser gets a user name and password for it with the call's page, good for a day or until that browser signs out.

The call service and the SFU see the server's address (or its VPN's, below), never the device's. What it costs:

- Every call's media passes through the server, both ways, for each browser on it: about 0.1 Mbit/s per person for sound, and 1 to 3 Mbit/s for each video sent or shown. The server's connection carries all of it.
- One more hop between the browser and the SFU, so a little more delay; through a VPN, the VPN's too.
- A UDP port browsers must reach: `DIRAC_SERVER_TURN_LISTEN` (`0.0.0.0:3478` by default), published as UDP next to Caddy's port, at the host browsers use for the server (or `DIRAC_SERVER_TURN_HOST`). Only UDP is offered: a browser on a network that blocks UDP cannot call.

In `compose.yaml`:

```yaml
  dirac:
    ports:
      - "3478:3478/udp"
```

A call never falls back to connecting directly. When a browser joins a call, the call's frame first asks the relay for an address; if none comes within 5 seconds (the port not published, or a firewall or network on the way blocking it), the call ends and the call view says so, with the port and what to do: publish it and let it through, or set `DIRAC_SERVER_CALLS=direct`, which lets the call's server see each device's address. At start the server logs the port browsers must reach, and warns when its relay listens on loopback while browsers come from other machines.

The server reaches a private or loopback address for a call only for the account's own homeserver, the call services that homeserver names and the SFUs those name, so that a call service another participant names cannot make the server reach into the network it runs in. The TURN relay sends to public addresses only. `DIRAC_SERVER_RELAY_PRIVATE` allows private ones for both, for an SFU on your own network with calls `relay`. It names for itself the address of the interface the machine's default route leaves by; `DIRAC_SERVER_TURN_RELAY_IP` names another, such as the VPN's public address, which saves the SFU a step. `DIRAC_SERVER_PROXY` cannot carry a call's media, so the server refuses to start with both: route the whole container through a VPN instead.

## Through a VPN

To keep the address of the machine the server runs on from the homeserver too, give the server's container no network but a VPN's: it shares the network of a VPN client container, which lets traffic out through the tunnel only. If the tunnel is down, the server reaches nothing, not even a DNS server, rather than falling back to the machine's own connection. Browsers still reach the server through Caddy on your network.

With [gluetun](https://github.com/qdm12/gluetun) as the VPN client (its documentation lists the settings for each VPN provider), the services in `compose.yaml` become:

```yaml
services:
  vpn:
    image: qmcgaw/gluetun
    restart: unless-stopped
    cap_add: [NET_ADMIN]
    devices: [/dev/net/tun:/dev/net/tun]
    environment:
      VPN_SERVICE_PROVIDER: your-provider
      # ...the provider's own settings...
      # Caddy reaches the server through the VPN container's firewall,
      # and browsers its call relay.
      FIREWALL_INPUT_PORTS: "8787,3478"
    # Browsers reach the call relay here, not through Caddy.
    ports:
      - "3478:3478/udp"

  dirac:
    image: dirac-server
    restart: unless-stopped
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    network_mode: "service:vpn"
    depends_on: [vpn]
    environment:
      DIRAC_SERVER_LISTEN: 0.0.0.0:8787
      DIRAC_SERVER_TRUSTED_PROXIES: private
    volumes:
      - dirac-data:/data
```

and the `Caddyfile` sends requests to `vpn:8787` instead of `dirac:8787`. The call relay's media then leaves through the tunnel too, so the SFU sees the VPN's address. gluetun's firewall lets nothing out of the shared network but the tunnel and the VPN server itself, and answers DNS itself through the tunnel.

Check it, from a throwaway container on the same network (`docker ps` shows the VPN container's name):

1. `docker run --rm --network container:<vpn container> curlimages/curl -s https://ifconfig.me` prints the VPN's address, not yours.
2. Cut the tunnel: on the host, drop traffic to the VPN server for a moment (`sudo iptables -I DOCKER-USER -d <VPN server address> -j DROP`). The same command now fails instead of printing your address, and `docker run --rm --network container:<vpn container> busybox nslookup example.org` finds nothing. Remove the rule afterwards (`sudo iptables -D DOCKER-USER -d <VPN server address> -j DROP`).

`DIRAC_SERVER_PROXY` sends the requests of every account (to the homeserver, and to the push gateway) and those for X posts' cards (to FxTwitter and the hosts of their media) through a proxy instead, but only those: the VPN covers everything the server does.
