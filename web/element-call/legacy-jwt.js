// Dirac's own script in Element Call's frame, loaded before Element Call's
// module starts (web/element-call/inject.mjs puts it in the copied
// index.html). It lets the frame get media from a participant whose call
// service (JWT service) only answers `/sfu/get`, the endpoint of older
// services, as Element Call 0.26 (Dirac 1.9.3) did: 0.29 asks such a service
// at `/get_token` only.
//
// It looks at one kind of request: a POST to a web address whose body is the
// direct OpenID subscriber request of this frame's room, account and device
// for the room's call. Every other request passes through untouched;
// the homeserver's route of the same name has another body. Such a request is
// sent as Element Call made it, but with no credentials of the page and no
// redirect followed, whatever its address and headers. When it says JSON in
// its headers, its address is a service's `/get_token` (the last path
// component, with no query or fragment) and it
// does not give a token (the service answers 404 or 405, or the request
// fails, as it does at an older service that refuses the cross-origin check
// of an unknown route), the same OpenID token is offered to `/sfu/get` beside
// it, on the same service: the address is the original one with only
// `get_token` replaced. That happens once per call of `fetch`; Element Call
// itself tries a failed token request up to five times. The answer of
// `/sfu/get` goes back to Element Call unchanged; when it gives nothing
// either, Element Call gets the first answer and shows the participant
// without media, as it would have. Nothing is kept or logged.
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

  // Whether the headers say JSON, read without changing them: a Headers
  // object, an array of pairs or a plain object. Anything else (an iterable
  // that reading would use up) does not count.
  function jsonHeaders(headers) {
    if (headers instanceof Headers) return isJson(headers.get('content-type'));
    var found = [];
    if (Array.isArray(headers)) {
      headers.forEach(function (pair) {
        if (Array.isArray(pair) && pair.length === 2 && /^content-type$/i.test(String(pair[0]))) {
          found.push(pair[1]);
        }
      });
    } else if (isObject(headers) && typeof headers[Symbol.iterator] !== 'function') {
      Object.keys(headers).forEach(function (name) {
        if (/^content-type$/i.test(name)) found.push(headers[name]);
      });
    } else {
      return false;
    }
    return found.length === 1 && isJson(found[0]);
  }

  // When the request is this frame's subscriber request: its address, its
  // parsed body, and whether it may be offered to `/sfu/get`. Else null.
  function subscriberRequest(input, init) {
    if (!(typeof input === 'string' || input instanceof URL) || !isObject(init)) return null;
    if (typeof init.method !== 'string' || init.method.toUpperCase() !== 'POST') return null;
    var url;
    try {
      url = new URL(String(input), window.location.href);
    } catch (e) {
      return null;
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (typeof init.body !== 'string') return null;
    var body;
    try {
      body = JSON.parse(init.body);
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
    // Headers last, once method, address and body are this request's, and
    // only for the retry: the protection does not depend on them.
    var parts = url.pathname.split('/');
    var retry =
      jsonHeaders(init.headers) &&
      parts[parts.length - 1] === 'get_token' &&
      url.search === '' &&
      url.hash === '' &&
      url.username === '' &&
      url.password === '';
    return { url: url, body: body, retry: retry };
  }

  function aborted(signal) {
    return !!(signal && signal.aborted);
  }

  function abortError(signal) {
    if (signal && signal.reason !== undefined) return signal.reason;
    return new DOMException('The operation was aborted.', 'AbortError');
  }

  // The request on its own terms: no credentials of the page, no redirect.
  function strict(init) {
    var copy = {};
    Object.keys(init).forEach(function (key) {
      copy[key] = init[key];
    });
    copy.credentials = 'omit';
    copy.redirect = 'error';
    return copy;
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

  window.fetch = function fetch(input, init) {
    var found = null;
    var options = null;
    try {
      found = subscriberRequest(input, init);
      if (found) options = strict(init);
    } catch (e) {
      found = null;
    }
    if (!found) return nativeFetch.apply(window, arguments);
    var signal = options.signal;
    var first = nativeFetch.call(window, input, options);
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
  };
})();
