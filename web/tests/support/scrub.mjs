/**
 * What a suite prints names no homeserver, call transport, account, room or
 * token, whichever servers it runs against: failure output ends up in logs
 * and reports.
 *
 * `scrubber(homeserver)` gives `scrub(text)`, and `learn(url)` for the
 * addresses of call transports the suite comes to know (a JWT service, an
 * SFU). Any other address in the text loses its host too, except the
 * loopback ones the suite runs the app on.
 */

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
    text = text
      .replace(JWT, '<token>')
      .replace(/(@|%40)[\w.=/+-]+(:|%3A)[\w.:%[\]-]+/gi, '<user>')
      .replace(/(!|%21)[\w-]{6,}((:|%3A)[\w.:%[\]-]+)?/gi, '<room>');
    text = named(text, homeserverHost, '<homeserver>');
    text = Array.from(transports).reduce((each, host) => named(each, host, '<transport>'), text);
    return text.replace(ADDRESS, (whole, scheme, host) =>
      host.startsWith('<') || LOOPBACK.test(host) ? whole : `${scheme}://<host>`
    );
  };
  return { scrub, learn };
};
