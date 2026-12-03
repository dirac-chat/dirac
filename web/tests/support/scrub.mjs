/**
 * What a suite prints names no homeserver, call transport, account, room or
 * token, whichever servers it runs against: failure output ends up in logs
 * and reports.
 *
 * `scrubber(homeserver)` gives `scrub(text)`, and `learn(url)` for the
 * addresses of call transports the suite comes to know (a JWT service, an
 * SFU). Any other address in the text loses its host too, except the
 * loopback ones the suite runs the app on. The value of any key named like a
 * credential is hidden whatever its shape, and any JWT wherever it stands.
 * Last, every unbroken run of 20 or more URL-safe characters is hidden,
 * whatever stands around it: a credential the rules above miss (a bare one,
 * one with an escaped quote inside, one under a percent-encoded key) is such
 * a run.
 */

/**
 * A key whose value is a credential, whatever the value looks like: an
 * access, refresh or login token, an OpenID token, a JWT, a password or a
 * secret.
 */
const SECRET_KEY = /^[\w.-]*(?:token|openid|jwt|password|secret)[\w.-]*$/i;

/** What stands in for a credential's value. */
const HIDDEN = '<secret>';

/**
 * The end of the JSON value that starts at `from` in `text`: a string (its
 * closing quote, with `\"` escapes, also inside JSON written as a string),
 * an object or array (its matching bracket), or anything else up to the next
 * separator.
 */
const valueEnd = (text, from) => {
  const first = text[from];
  if (first === '"' || first === "'") {
    for (let at = from + 1; at < text.length; at += 1) {
      if (text[at] === '\\') {
        // An escaped quote inside JSON written as a string closes it too.
        if (text[at + 1] === first) return at + 2;
        at += 1;
      } else if (text[at] === first) return at + 1;
    }
    return text.length;
  }
  if (first === '{' || first === '[') {
    let depth = 0;
    let quoted = false;
    for (let at = from; at < text.length; at += 1) {
      const c = text[at];
      if (quoted) {
        if (c === '\\') at += 1;
        else if (c === '"') quoted = false;
      } else if (c === '"') quoted = true;
      else if (c === '{' || c === '[') depth += 1;
      else if (c === '}' || c === ']') {
        depth -= 1;
        if (depth === 0) return at + 1;
      }
    }
    return text.length;
  }
  const rest = /^[^,}\]\s|&]*/.exec(text.slice(from));
  return from + (rest ? rest[0].length : 0);
};

/**
 * Replaces the value of every key named like a credential: in JSON and
 * JavaScript objects (`"key": value`, `\"key\":value`, `key: 'value'`)
 * and in query strings, form bodies and headers (`key=value`).
 */
const hideSecrets = (input) => {
  let text = input;
  // `"key": value` and its escaped and unquoted forms.
  const field = /(\\?["']?)([\w.-]+)\1\s*:\s*(\\?)/g;
  let out = '';
  let last = 0;
  for (let found = field.exec(text); found; found = field.exec(text)) {
    const [whole, , key, escape] = found;
    const start = found.index + whole.length;
    if (SECRET_KEY.test(key) && start < text.length) {
      let end;
      if (escape && text[start] === '"') {
        // JSON written as a string: the value ends at the next `\"`.
        const close = text.indexOf('\\"', start + 1);
        end = close < 0 ? text.length : close + 2;
      } else {
        end = valueEnd(text, start);
      }
      if (end > start) {
        out += text.slice(last, start - escape.length) + HIDDEN;
        last = end;
        field.lastIndex = end;
      }
    }
  }
  text = out + text.slice(last);
  // `key=value` up to the next separator.
  text = text.replace(/([\w.-]+)=([^&\s"'#;,]*)/g, (whole, key) =>
    SECRET_KEY.test(key) ? `${key}=${HIDDEN}` : whole
  );
  // `Authorization: Bearer value`.
  return text.replace(/\b(Bearer)\s+[\w.~+/=-]+/gi, `$1 ${HIDDEN}`);
};

/** A run of URL-safe characters (unreserved, and `%` of percent-encoding) long enough to be a credential. */
const LONG_RUN = /[A-Za-z0-9_.~%-]{20,}/g;

/** What stands in for such a run. */
const LONG = '<long>';

const LOOPBACK = /^(127\.\d+\.\d+\.\d+|localhost|\[::1\])(:\d+)?$/i;

/** A JSON Web Token: three base64url parts, the first a JSON object. */
const JWT = /eyJ[\w-]*\.[\w-]+\.[\w-]*/g;

/** Addresses with a scheme. */
const ADDRESS = /\b(https?|wss?):\/\/([^/\s"'<>`|\\]+)/gi;

/** Fields that name a transport by address. */
const TRANSPORT_FIELD = /"(?:livekit_service_url|livekit_url|url)"\s*:\s*"([^"]+)"/g;

export const scrubber = (homeserver) => {
  const homeserverHost = new URL(homeserver).host;
  const transports = new Set();
  const learn = (url) => {
    try {
      const { host } = new URL(url);
      if (host && host !== homeserverHost && !LOOPBACK.test(host)) transports.add(host);
    } catch {
      // Not an address.
    }
  };
  const named = (text, host, name) =>
    text.replaceAll(host, name).replaceAll(encodeURIComponent(host), name);
  const scrub = (input) => {
    let text = String(input);
    Array.from(text.matchAll(TRANSPORT_FIELD)).forEach(([, url]) => learn(url));
    text = hideSecrets(text)
      .replace(JWT, '<token>')
      .replace(/(@|%40)[\w.=/+-]+(:|%3A)[\w.:%[\]-]+/gi, '<user>')
      .replace(/(!|%21)[\w-]{6,}((:|%3A)[\w.:%[\]-]+)?/gi, '<room>');
    text = named(text, homeserverHost, '<homeserver>');
    text = Array.from(transports).reduce((each, host) => named(each, host, '<transport>'), text);
    text = text.replace(ADDRESS, (whole, scheme, host) =>
      host.startsWith('<') || LOOPBACK.test(host) ? whole : `${scheme}://<host>`
    );
    return text.replace(LONG_RUN, LONG);
  };
  return { scrub, learn };
};
