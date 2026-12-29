// Dirac's own script in Element Call's frame, loaded before Element Call's
// module starts (web/element-call/inject.mjs puts it in the copied
// index.html). It has three parts.
//
// The first keeps the page to its place: Element Call runs in the frame the
// app makes for a call and nowhere else. Opened as a page of its own it
// loads no further and gives way to the app. This part stays for good.
//
// The second lets the frame get media from a participant whose call
// service (JWT service) only answers `/sfu/get`, the endpoint of older
// services, as Element Call 0.26 (Dirac 1.9.3) did: 0.29 asks such a service
// at `/get_token` only.
//
// It looks at one kind of request: a POST whose body is the direct OpenID
// subscriber request of this frame's room, account and device for the
// room's call, whatever form it comes in (a string, a Blob, a buffer, a
// stream or a Request object). The arguments of `fetch` are read once, into
// the one request they make, and that request is what is checked and sent.
// Every other request passes through as that request; the homeserver's
// route of the same name has another body. To read a POST's body the script
// reads a copy of it. A POST whose body is larger than a subscriber
// request's could be one the script cannot tell: it is refused. A subscriber
// request is sent with no credentials of the page and no redirect followed,
// whatever its address and headers, and is never sent without: one the
// script cannot make, copy or read is refused. When its headers say JSON,
// its address is a service's `/get_token` (the last path component, with no
// query or fragment, not even an empty one) and it does not give a token
// (the service answers 404 or 405, or the request fails, as it does at an
// older service that refuses the cross-origin check of an unknown route),
// the same OpenID token is offered to `/sfu/get` beside it, on the same
// service: the address is the original one with only `get_token` replaced.
// A request its arguments cannot make (a header name native fetch refuses)
// is refused as native fetch refuses it, and offered nowhere. That happens
// once per call of `fetch`; Element Call itself tries a failed token request
// up to five times. The answer of `/sfu/get` goes back to Element Call
// unchanged; when it gives nothing either, Element Call gets the first
// answer and shows the participant without media, as it would have. Nothing
// is kept or logged.
//
// The second part can be removed in one commit once no such services are
// left: `diracLegacyJwt` below and the tests of it (its cases in
// legacy-jwt.test.mjs, web/tests/call-legacy.browser.mjs with
// support/legacyJwt.mjs, and support/legacyFrame.mjs with its steps in the
// desktop and Android suites). The file itself, inject.mjs, frame-html.mjs
// and the frame check in scripts/check-web-dist.mjs stay for the first part.
//
// The third is for Firefox alone, where whoever came to a call could stay
// silent or unseen; `diracFirefoxSlots` below says why and when it can go.
// In every other browser it touches nothing.
(function diracCallFrame() {
  'use strict';

  // The element of the frame this page is in, when the page around it is of
  // the same origin, as the app is; null anywhere else.
  if (window.frameElement) return;
  // Nothing after this script is read, Element Call's module with it.
  window.stop();
  window.location.replace('/');
})();

(function diracLegacyJwt() {
  'use strict';

  if (!window.frameElement) return;
  var nativeFetch = window.fetch;
  if (typeof nativeFetch !== 'function') return;
  var query = new URLSearchParams(window.location.search);
  var roomId = query.get('roomId');
  var userId = query.get('userId');
  var deviceId = query.get('deviceId');
  if (!roomId || !userId || !deviceId) return;
  var SLOT = 'm.call#ROOM';

  function isObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }

  function sameKeys(value, keys) {
    var own = Object.keys(value).sort();
    return own.length === keys.length && own.join('\n') === keys.slice().sort().join('\n');
  }

  function isJson(type) {
    return (
      typeof type === 'string' && type.split(';')[0].trim().toLowerCase() === 'application/json'
    );
  }

  // The most of a body the script reads. Element Call's subscriber request
  // is far smaller; the frame makes no larger POST.
  var MAX_BODY = 65536;

  // The body of `request`, read from a copy: its text, or null when it is
  // larger than the script reads. Rejects when it cannot be read.
  function bodyText(request) {
    var copy = request.clone();
    if (!copy.body || typeof copy.body.getReader !== 'function') {
      // An engine without request streams reads the copy whole.
      return copy.arrayBuffer().then(function (bytes) {
        return bytes.byteLength > MAX_BODY ? null : new TextDecoder().decode(bytes);
      });
    }
    var reader = copy.body.getReader();
    var chunks = [];
    var size = 0;
    function next() {
      return reader.read().then(function (step) {
        if (step.done) {
          var all = new Uint8Array(size);
          var at = 0;
          chunks.forEach(function (chunk) {
            all.set(chunk, at);
            at += chunk.byteLength;
          });
          return new TextDecoder().decode(all);
        }
        size += step.value.byteLength;
        if (size > MAX_BODY) {
          reader.cancel().catch(function () {});
          return null;
        }
        chunks.push(step.value);
        return next();
      });
    }
    return next();
  }

  // When `request` with body `text` is this frame's subscriber request: its
  // address, its parsed body, and whether it may be offered to `/sfu/get`.
  // Else null.
  function subscriberRequest(request, text) {
    if (typeof text !== 'string') return null;
    var url;
    try {
      url = new URL(request.url);
    } catch (e) {
      return null;
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    var body;
    try {
      body = JSON.parse(text);
    } catch (e) {
      return null;
    }
    if (!isObject(body) || !sameKeys(body, ['room_id', 'slot_id', 'openid_token', 'member'])) {
      return null;
    }
    var member = body.member;
    var token = body.openid_token;
    if (
      body.room_id !== roomId ||
      body.slot_id !== SLOT ||
      !isObject(token) ||
      typeof token.access_token !== 'string' ||
      !isObject(member) ||
      typeof member.id !== 'string' ||
      member.claimed_user_id !== userId ||
      member.claimed_device_id !== deviceId
    ) {
      return null;
    }
    // Headers last, once address and body are this request's, and only for
    // the retry: the protection does not depend on them. An empty query or
    // fragment shows only in the full address.
    var parts = url.pathname.split('/');
    var retry = false;
    try {
      retry =
        isJson(request.headers.get('content-type')) &&
        parts[parts.length - 1] === 'get_token' &&
        url.href.indexOf('?') < 0 &&
        url.href.indexOf('#') < 0 &&
        url.username === '' &&
        url.password === '';
    } catch (e) {
      retry = false;
    }
    return { url: url, body: body, retry: retry };
  }

  function aborted(signal) {
    return !!(signal && signal.aborted);
  }

  function abortError(signal) {
    if (signal && signal.reason !== undefined) return signal.reason;
    return new DOMException('The operation was aborted.', 'AbortError');
  }

  function legacy(found, signal) {
    var url = new URL(found.url.href);
    var parts = url.pathname.split('/');
    parts[parts.length - 1] = 'sfu';
    parts.push('get');
    url.pathname = parts.join('/');
    return nativeFetch.call(window, url.href, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        room: found.body.room_id,
        openid_token: found.body.openid_token,
        device_id: found.body.member.claimed_device_id,
      }),
      credentials: 'omit',
      redirect: 'error',
      signal: signal,
    });
  }

  // `request` sent as its subscriber request: on its own terms, with no
  // credentials of the page and no redirect, and offered to `/sfu/get` when
  // it may be.
  function protectedFetch(request, found) {
    var strict = new Request(request, { credentials: 'omit', redirect: 'error' });
    var signal = strict.signal;
    var first = nativeFetch.call(window, strict);
    if (!found.retry) return first;
    return first.then(
      function (response) {
        if (response.status !== 404 && response.status !== 405) return response;
        if (aborted(signal)) throw abortError(signal);
        return legacy(found, signal).then(
          function (older) {
            return older.ok ? older : response;
          },
          function () {
            if (aborted(signal)) throw abortError(signal);
            return response;
          }
        );
      },
      function (error) {
        // Canceled: no second request.
        if (aborted(signal) || (error && error.name === 'AbortError')) throw error;
        return legacy(found, signal).then(
          function (older) {
            if (older.ok) return older;
            throw error;
          },
          function () {
            if (aborted(signal)) throw abortError(signal);
            throw error;
          }
        );
      }
    );
  }

  window.fetch = function fetch(input, init) {
    // The one request these arguments make, read once: what is checked is
    // what is sent. One that cannot be made is refused here, as native
    // fetch would refuse it.
    var request;
    try {
      request = new Request(input, init);
    } catch (error) {
      return Promise.reject(error);
    }
    if (request.method !== 'POST') return nativeFetch.call(window, request);
    return new Promise(function (resolve) {
      resolve(bodyText(request));
    }).then(function (text) {
      if (text === null) throw new TypeError('The request body is too large to check.');
      var found = subscriberRequest(request, text);
      if (!found) return nativeFetch.call(window, request);
      return protectedFetch(request, found);
    });
  };
})();

// Firefox: whoever comes to a call is heard and seen.
//
// LiveKit's server keeps the slots (media sections) of people who left, as
// `a=inactive`, and gives them to whoever comes next. It sends the first
// packets at once, before Firefox has the answer that announces them, and
// they do not name their slot. When one slot of that kind is left in use,
// Firefox takes the packets for that one's by their format alone, and turns
// it to the new sender and back. If that meets the setup of the right slot,
// the right one gets nothing for as long as the person stays.
//
// So a slot this page would receive on and the server has no use for now is
// given to Firefox as open but empty: `a=sendonly`, and `a=msid:-`, no
// stream (without that line Firefox makes one up and tells the page of it).
// There is never one slot alone then, and Firefox waits for the answer. The
// person's stream goes with them, as it does with `a=inactive`.
// The answer is changed here only, on its way into Firefox: the server is
// told nothing else. An offer of the server, as older ones make, is left as
// it is, since what Firefox answers to it goes back.
//
// It can go once Firefox no longer gives a slot with a source of its own the
// packets of another by their format (MediaPipelineFilter; it did not from
// 125 to 137, bugs 1874471 and 1949282), or once every LiveKit server in use
// spares Firefox the used slots, as it does Safari. `call-slots` in
// web/tests tells: it fails in Firefox without this.
(function diracFirefoxSlots() {
  'use strict';

  if (!window.frameElement) return;
  // Only Gecko, Firefox's engine, has this property, whatever name the
  // browser goes by.
  if (!('mozInnerScreenX' in window)) return;
  var connection = window.RTCPeerConnection && window.RTCPeerConnection.prototype;
  if (!connection || typeof connection.setRemoteDescription !== 'function') return;
  var nativeSet = connection.setRemoteDescription;

  // `sdp` in its media sections, after what comes before the first.
  function sections(sdp) {
    return sdp.split(/^(?=m=)/m);
  }

  function midOf(section) {
    var found = /^a=mid:(\S+)/m.exec(section);
    return found && found[1];
  }

  // `answer` with the slots of `offer` that only receive open but empty.
  function withOpenSlots(answer, offer) {
    var receiving = sections(offer)
      .filter(function (section) {
        return /^m=(audio|video) /.test(section) && /^a=recvonly\r?$/m.test(section);
      })
      .map(midOf);
    return sections(answer)
      .map(function (section) {
        // Port 0: the section is refused, not unused.
        if (!/^m=(audio|video) [1-9]/.test(section)) return section;
        var mid = midOf(section);
        if (mid === null || receiving.indexOf(mid) < 0) return section;
        // One that names a stream or a source is somebody's still.
        if (/^a=(msid|ssrc):/m.test(section)) return section;
        return section.replace(/^a=inactive(\r?)$/m, 'a=sendonly$1\na=msid:-$1');
      })
      .join('');
  }

  connection.setRemoteDescription = function setRemoteDescription(description) {
    var offer = this.localDescription;
    if (
      !description ||
      description.type !== 'answer' ||
      typeof description.sdp !== 'string' ||
      !offer
    ) {
      return nativeSet.apply(this, arguments);
    }
    var sdp = withOpenSlots(description.sdp, offer.sdp);
    if (sdp === description.sdp) return nativeSet.apply(this, arguments);
    var given = Array.prototype.slice.call(arguments);
    given[0] = { type: 'answer', sdp: sdp };
    return nativeSet.apply(this, given);
  };
})();
