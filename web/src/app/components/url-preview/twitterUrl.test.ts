import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getPreviewUrl,
  getTwitterProfileHandle,
  getTwitterStatusApiUrl,
  isTwitterUrl,
} from './twitterUrl';

test('redirect links use the same API, fallback, and rich-card routing as X links', () => {
  const hosts = [
    'x.com',
    'www.x.com',
    'twitter.com',
    'www.twitter.com',
    'mobile.twitter.com',
    'mobile.x.com',
    'm.twitter.com',
    'm.x.com',
    'fxtwitter.com',
    'fixupx.com',
    'twittpr.com',
    'vxtwitter.com',
    'fixvx.com',
    'xfixup.com',
    'pxtwitter.com',
    'xeezz.com',
    'twitterez.com',
    'jobna.me',
    'girlcockx.com',
    'stupidpenisx.com',
    'gockx.com',
    'yiffx.com',
    'skibidix.com',
    'mpregx.com',
    'furryfeetx.com',
    'hotyurisex.com',
    'boypussyx.com',
    'boycuntx.com',
    'cunnyx.com',
    'yaoisex.com',
    'autistic.kids',
    'forsenx.com',
    'ucobx.com',
    'hitlerx.com',
    'peepeepoopoodumdumtwitterx.org',
    'imthehottest18yearoldononlyfansx.com',
    'niggerfaggotx.com',
    'd.xfixup.com',
    'www.jobna.me',
    't.girlcockx.com',
    'www.fixupx.com',
    'd.fxtwitter.com',
    'dl.fixupx.com',
    'g.fxtwitter.com',
    't.twittpr.com',
    'm.fxtwitter.com',
    'c.vxtwitter.com',
    'FIXVX.COM',
  ];
  hosts.forEach((host) => {
    const url = `https://${host}/alice/status/1234567890123456789/photo/1?s=20#media`;
    assert.equal(isTwitterUrl(url), true, host);
    assert.equal(
      getTwitterStatusApiUrl(url, 'es'),
      'https://api.fxtwitter.com/alice/status/1234567890123456789/es',
      host
    );
    assert.equal(
      getPreviewUrl(url),
      'https://fxtwitter.com/alice/status/1234567890123456789',
      host
    );
    assert.equal(getTwitterProfileHandle(url), null, host);
  });
});

test('status suffixes are stripped and the app language determines the API translation', () => {
  ['/photo/1', '/video/1', '/ja', '', '/'].forEach((suffix) => {
    ['/alice/status/20', '/i/web/status/20', '/i/status/20', '/status/20'].forEach((path) => {
      const url = `https://fixupx.com${path}${suffix}?s=20#fragment`;
      assert.equal(getTwitterStatusApiUrl(url), `https://api.fxtwitter.com${path}`);
      assert.equal(getTwitterStatusApiUrl(url, 'en'), `https://api.fxtwitter.com${path}/en`);
      assert.equal(getPreviewUrl(url), `https://fxtwitter.com${path}`);
    });
  });
});

test('HTTP links fetch from the canonical HTTPS service without carrying over ports', () => {
  const url = 'http://fixvx.com:8080/alice/status/20?s=20';
  assert.equal(isTwitterUrl(url), true);
  assert.equal(getTwitterStatusApiUrl(url), 'https://api.fxtwitter.com/alice/status/20');
  assert.equal(getPreviewUrl(url), 'https://fxtwitter.com/alice/status/20');
});

test('profiles on redirect domains use the existing profile API flow', () => {
  [
    'x.com',
    'twitter.com',
    'fxtwitter.com',
    'fixupx.com',
    'twittpr.com',
    'vxtwitter.com',
    'fixvx.com',
  ].forEach((host) => {
    const url = `https://${host}/alice/?s=20`;
    assert.equal(isTwitterUrl(url), true);
    assert.equal(getTwitterProfileHandle(url), 'alice');
    assert.equal(getTwitterStatusApiUrl(url), null);
    assert.equal(getPreviewUrl(url), url);
  });
  ['/', '/home', '/i', '/search?q=alice'].forEach((path) => {
    assert.equal(getTwitterProfileHandle(`https://fixupx.com${path}`), null);
  });
});

test('unrelated hosts, lookalike domains, invalid URLs, and non-web schemes stay out of Twitter routing', () => {
  [
    'https://example.com/alice/status/20',
    'https://notfxtwitter.com/alice/status/20',
    'https://fixupx.com.example.com/alice/status/20',
    'https://fixvx.com@example.com/alice/status/20',
    'https://notjobna.me/alice/status/20',
    'https://autistic.kids.example.com/alice/status/20',
    'https://example.com/?url=https://x.com/alice/status/20',
    'https://fxbsky.app/profile/alice/post/20',
    'ftp://fxtwitter.com/alice/status/20',
    'javascript:alert(1)', // eslint-disable-line no-script-url -- rejected URL input
    '//fixupx.com/alice/status/20',
    'invalid URL',
  ].forEach((url) => {
    assert.equal(isTwitterUrl(url), false, url);
    assert.equal(getTwitterStatusApiUrl(url), null, url);
    assert.equal(getTwitterProfileHandle(url), null, url);
    assert.equal(getPreviewUrl(url), url);
  });
});
