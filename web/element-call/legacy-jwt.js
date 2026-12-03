// Dirac's own script in Element Call's frame, loaded before Element Call's
// module starts (web/element-call/inject.mjs puts it in the copied
// index.html). It lets the frame get media from a participant whose call
// service (JWT service) only answers `/sfu/get`, the endpoint of older
// services, as Element Call 0.26 (Dirac 1.9.3) did: 0.29 asks such a service
// at `/get_token` only.
//
// It changes one request: a JSON POST whose last path component is
// `get_token` and whose body is the direct OpenID subscriber request of this
// frame's room, account and device for the room's call. Every other request
// passes through untouched; the homeserver's route of the same name has
// another body. That request is sent as Element Call made it, with no
// credentials of the page and no redirect followed. When it does not give a
// token (the service answers 404 or 405, or the request fails, as it does at
// an older service that refuses the cross-origin check of an unknown route),
// the same OpenID token is offered once to `/sfu/get` beside it, on the same
// service: the address is the original one with only `get_token` replaced.
// Its answer goes back to Element Call unchanged; when it gives nothing
// either, Element Call gets the first answer and shows the participant
// without media, as it would have. Nothing is kept or logged.
//
// It can be removed in one commit once no such services are left: this
// file, inject.mjs, their lines in vite.config.js and the frame check in
// scripts/check-web-dist.mjs.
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

  // The parsed body when the request is this frame's subscriber request, or
  // null.
  function subscriberRequest(input, init) {
    if (!(typeof input === 'string' || input instanceof URL) || !isObject(init)) return null;
    if (String(init.method || '').toUpperCase() !== 'POST') return null;
    if (typeof init.body !== 'string') return null;
    var type = new Headers(init.headers || {}).get('content-type') || '';
    if (type.split(';')[0].trim().toLowerCase() !== 'application/json') return null;
    var url;
    try {
      url = new URL(String(input), window.location.href);
    } catch (e) {
      return null;
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    var parts = url.pathname.split('/');
    if (parts[parts.length - 1] !== 'get_token') return null;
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
    return { url: url, body: body };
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
    var found = subscriberRequest(input, init);
    if (!found) return nativeFetch.apply(window, arguments);
    var signal = init.signal;
    var first = nativeFetch.call(window, input, strict(init));
    return first.then(
      function (response) {
        if (response.status !== 404 && response.status !== 405) return response;
        if (aborted(signal)) throw abortError(signal);
        return legacy(found, signal).then(
          function (older) {
            return older.ok ? older : response;
          },
          function (error) {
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
