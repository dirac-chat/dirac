// Dirac's own script in Element Call's frame, loaded before Element Call's
// module starts (web/element-call/inject.mjs puts it in the copied
// index.html). It lets the frame get media from a participant whose call
// service (JWT service) only answers `/sfu/get`, the endpoint of older
// services, as Element Call 0.26 (Dirac 1.9.3) did: 0.29 asks such a service
// at `/get_token` only.
//
// It looks at one kind of request: a POST whose body is the direct OpenID
// subscriber request of this frame's room, account and device for the
// room's call, whatever form it comes in (a string, a Blob, a buffer, a
// stream or a Request object). Every other request passes through: anything
// but a POST untouched, a POST as the one request its arguments make; the
// homeserver's route of the same name has another body. To read the body
// the script makes that request once and reads a copy of it. A subscriber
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
// It can be removed in one commit once no such services are left: this
// file, inject.mjs and frame-html.mjs, their lines in vite.config.js, the
// frame check in scripts/check-web-dist.mjs, and the tests that load it
// (legacy-jwt.test.mjs, web/tests/call-legacy.browser.mjs with
// support/legacyJwt.mjs, support/legacyFrame.mjs with its steps in the
// desktop and Android suites, and the frame cases of
// scripts/check-web-dist.test.mjs).
(function diracLegacyJwt() {
  'use strict';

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

  // A subscriber request's body is small: a larger one is not one.
  var MAX_BODY = 65536;

  // Whether the arguments of `fetch` ask for a POST, read as fetch reads
  // them: the options' method, else the Request's, else GET.
  function isPost(input, init) {
    var method;
    if (init !== undefined && init !== null && init.method !== undefined) method = init.method;
    else if (input instanceof Request) method = input.method;
    else return false;
    return String(method).toUpperCase() === 'POST';
  }

  // The body of `request`, read from a copy: its text, or null when it is
  // larger than a subscriber request's. Rejects when it cannot be read.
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
        // Cancelled: no second request.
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
    var post;
    try {
      post = isPost(input, init);
    } catch (e) {
      post = false;
    }
    if (!post) return nativeFetch.apply(window, arguments);
    // The one request these arguments make, read once: what is checked is
    // what is sent. One that cannot be made is refused here, as native
    // fetch would refuse it.
    var request;
    try {
      request = new Request(input, init);
    } catch (error) {
      return Promise.reject(error);
    }
    return bodyText(request).then(function (text) {
      var found = subscriberRequest(request, text);
      if (!found) return nativeFetch.call(window, request);
      return protectedFetch(request, found);
    });
  };
})();
