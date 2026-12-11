// The Dirac server's script in Element Call's frame, unless calls are off
// (DIRAC_SERVER_CALLS). The server puts it first in the frame's page, before
// any script of Element Call's or Dirac's own, so that every request the
// frame makes passes it:
//
// - a request (fetch, XMLHttpRequest, sendBeacon) to any other origin goes
//   to the server's relay route instead, which sends it on from the
//   server's address, or refuses it when it is not a call's;
// - a WebSocket to any other origin (the call server's signaling) goes to
//   the server's socket relay;
// - with calls `relay`, a peer connection uses the server's TURN relay
//   only, for every candidate (iceTransportPolicy "relay"), so that the
//   call's server sees the server's address and never this device's. As the
//   frame loads, a probe asks that relay for an address; when none comes
//   within PROBE_MS (its UDP port not published, or blocked on the way), the
//   frame tells the app ("dirac-call-relay-unreachable"), which ends the
//   call and says why, and no peer connection is made: the call never falls
//   back to a direct one;
// - with calls `direct`, the media goes to the call's server directly, which
//   sees this device's address, but no STUN server elsewhere is asked for
//   it: the call's server, which this device reaches anyway, learns it from
//   the connection itself.
//
// The frame's Content Security Policy lets it connect to the server only, so
// that whatever this script would miss is refused by the browser.
(function diracCallRelay() {
  "use strict";

  var meta = document.querySelector('meta[name="dirac-call-relay"]');
  var settings = null;
  try {
    settings = meta ? JSON.parse(meta.getAttribute("content")) : null;
  } catch (e) {
    settings = null;
  }
  var turn = settings && settings.turn;
  var direct = !!settings && settings.media === "direct";
  // How long the relay may take to give an address: one round trip, with
  // room for a slow network's retries.
  var PROBE_MS = 5000;
  var unreachable = false;
  var UNREACHABLE =
    "This Dirac server's call relay cannot be reached from this device";
  var account = new URLSearchParams(window.location.search).get("userId") || "";
  var own = window.location.origin;
  var socketOrigin = own.replace(/^http/, "ws");

  function foreign(url) {
    return (
      (url.protocol === "https:" || url.protocol === "http:") &&
      url.origin !== own
    );
  }

  function parse(value) {
    try {
      return new URL(String(value), window.location.href);
    } catch (e) {
      return null;
    }
  }

  function relayed(url) {
    return (
      own +
      "/_dirac/relay?to=" +
      encodeURIComponent(url.href) +
      "&account=" +
      encodeURIComponent(account)
    );
  }

  // fetch: a request elsewhere is made again to the relay route, with the
  // same method, headers, body and signal, and this server's credentials.
  var nativeFetch = window.fetch;
  if (typeof nativeFetch === "function") {
    window.fetch = function fetch(input, init) {
      var request;
      try {
        request = new Request(input, init);
      } catch (e) {
        return Promise.reject(e);
      }
      var url = parse(request.url);
      if (!url || !foreign(url)) return nativeFetch.call(window, request);
      var hasBody = request.method !== "GET" && request.method !== "HEAD";
      return (
        hasBody ? request.arrayBuffer() : Promise.resolve(undefined)
      ).then(function (body) {
        return nativeFetch.call(
          window,
          new Request(relayed(url), {
            method: request.method,
            headers: request.headers,
            body: body,
            signal: request.signal,
            credentials: "same-origin",
            cache: "no-store",
          })
        );
      });
    };
  }

  // XMLHttpRequest: its address, as it is opened.
  if (window.XMLHttpRequest) {
    var nativeOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function open(method, address) {
      var url = parse(address);
      var args = Array.prototype.slice.call(arguments);
      if (url && foreign(url)) args[1] = relayed(url);
      return nativeOpen.apply(this, args);
    };
  }

  // sendBeacon: its address.
  if (navigator.sendBeacon) {
    var nativeBeacon = navigator.sendBeacon.bind(navigator);
    navigator.sendBeacon = function sendBeacon(address, data) {
      var url = parse(address);
      return nativeBeacon(url && foreign(url) ? relayed(url) : address, data);
    };
  }

  // WebSocket: one elsewhere opens the server's socket relay, which opens
  // the one asked for.
  var NativeSocket = window.WebSocket;
  if (NativeSocket) {
    var RelayedSocket = function WebSocket(address, protocols) {
      var url = parse(address);
      if (url && (url.protocol === "wss:" || url.protocol === "ws:")) {
        var as = new URL(url.href);
        as.protocol = url.protocol === "wss:" ? "https:" : "http:";
        if (as.origin !== own) {
          address =
            socketOrigin +
            "/_dirac/relay/socket?to=" +
            encodeURIComponent(url.href);
          protocols = undefined;
        }
      }
      return protocols === undefined
        ? new NativeSocket(address)
        : new NativeSocket(address, protocols);
    };
    RelayedSocket.prototype = NativeSocket.prototype;
    ["CONNECTING", "OPEN", "CLOSING", "CLOSED"].forEach(function (name) {
      Object.defineProperty(RelayedSocket, name, { value: NativeSocket[name] });
    });
    window.WebSocket = RelayedSocket;
  }

  // Peer connections: the server's TURN relay only, when calls go through
  // it. Without it none can be made: a direct one would show this device's
  // address. With direct calls, the configuration without STUN servers.
  var NativePeer = window.RTCPeerConnection;
  if (NativePeer) {
    var withoutStun = function (configuration) {
      var config = {};
      if (configuration) {
        Object.keys(configuration).forEach(function (key) {
          config[key] = configuration[key];
        });
      }
      if (Array.isArray(config.iceServers)) {
        config.iceServers = config.iceServers
          .map(function (server) {
            var urls = [].concat(server.urls).filter(function (url) {
              return !/^stuns?:/i.test(String(url));
            });
            var kept = {};
            Object.keys(server).forEach(function (key) {
              kept[key] = server[key];
            });
            kept.urls = urls;
            return kept;
          })
          .filter(function (server) {
            return server.urls.length > 0;
          });
      }
      return config;
    };
    var relayOnly = function (configuration) {
      if (direct) return withoutStun(configuration);
      if (!turn)
        throw new Error(
          "Calls go through the Dirac server, which gave no relay"
        );
      if (unreachable) throw new Error(UNREACHABLE);
      var config = {};
      if (configuration) {
        Object.keys(configuration).forEach(function (key) {
          config[key] = configuration[key];
        });
      }
      config.iceServers = [
        {
          urls: turn.urls,
          username: turn.username,
          credential: turn.credential,
        },
      ];
      config.iceTransportPolicy = "relay";
      return config;
    };
    var RelayedPeer = function RTCPeerConnection(configuration) {
      if (!(this instanceof RelayedPeer))
        throw new TypeError("Use 'new' to construct");
      return Reflect.construct(
        NativePeer,
        [relayOnly(configuration)],
        new.target
      );
    };
    RelayedPeer.prototype = NativePeer.prototype;
    Object.setPrototypeOf(RelayedPeer, NativePeer);
    var nativeSet = NativePeer.prototype.setConfiguration;
    NativePeer.prototype.setConfiguration = function setConfiguration(
      configuration
    ) {
      return nativeSet.call(this, relayOnly(configuration));
    };
    window.RTCPeerConnection = RelayedPeer;
    if (window.webkitRTCPeerConnection)
      window.webkitRTCPeerConnection = RelayedPeer;

    // The probe: a relay candidate is the relay's answer to an allocation,
    // so one arriving shows the relay reachable with these credentials.
    if (!direct && turn) {
      var port = (String(turn.urls[0]).match(/:(\d+)(?:\?|$)/) || [])[1];
      var probe = new NativePeer({
        iceServers: [
          {
            urls: turn.urls,
            username: turn.username,
            credential: turn.credential,
          },
        ],
        iceTransportPolicy: "relay",
      });
      var settled = false;
      var settle = function (reached) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          probe.close();
        } catch (e) {
          // Closed already.
        }
        if (reached) return;
        unreachable = true;
        try {
          window.parent.postMessage(
            {
              type: "dirac-call-relay-unreachable",
              port: port ? Number(port) : null,
            },
            own
          );
        } catch (e) {
          // No app around the frame: its calls fail all the same.
        }
      };
      var timer = setTimeout(function () {
        settle(false);
      }, PROBE_MS);
      probe.onicecandidate = function (event) {
        if (event.candidate && / typ relay /.test(event.candidate.candidate))
          settle(true);
      };
      try {
        probe.createDataChannel("dirac-relay-probe");
        probe
          .createOffer()
          .then(function (offer) {
            return probe.setLocalDescription(offer);
          })
          .catch(function () {
            settle(false);
          });
      } catch (e) {
        settle(false);
      }
    }
  }
})();
