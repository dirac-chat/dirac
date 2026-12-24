import assert from 'node:assert/strict';
import test from 'node:test';
import {
  fxTwitterApiUrl,
  fxTwitterAskerNote,
  getPreviewUrl,
  getTwitterProfileHandle,
  getTwitterStatusApiUrl,
  isTwitterUrl,
  onTweetMediaHost,
  tweetMediaUrl,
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

// A page marked as served by a Dirac server, for the length of `run`.
function onServedPage(run: () => void) {
  const page = globalThis as { document?: unknown; location?: unknown };
  const before = page.document;
  const beforeLocation = page.location;
  page.location = { origin: 'https://dirac.example.org' };
  page.document = {
    querySelector: (selector: string) =>
      selector === 'meta[name="dirac-host"]' ? { getAttribute: () => 'server' } : null,
  };
  try {
    run();
  } finally {
    page.document = before;
    page.location = beforeLocation;
  }
}

test('a page of a Dirac server asks its own server for tweets and their media', () => {
  const photo = 'https://pbs.twimg.com/media/sample.jpg?name=orig';
  assert.equal(fxTwitterApiUrl('/someone'), 'https://api.fxtwitter.com/someone');
  assert.equal(tweetMediaUrl(photo), photo);
  onServedPage(() => {
    assert.equal(fxTwitterApiUrl('/someone'), '/_dirac/tweets/api/someone');
    assert.equal(
      getTwitterStatusApiUrl('https://x.com/someone/status/20', 'en'),
      '/_dirac/tweets/api/someone/status/20/en'
    );
    assert.equal(
      tweetMediaUrl(photo),
      `https://dirac.example.org/_dirac/tweets/media?url=${encodeURIComponent(photo)}`
    );
    assert.equal(
      tweetMediaUrl('https://video.twimg.com/a/b.mp4'),
      `https://dirac.example.org/_dirac/tweets/media?url=${encodeURIComponent(
        'https://video.twimg.com/a/b.mp4'
      )}`
    );
    // Anywhere else, the address itself, as in the desktop window.
    [
      'https://example.org/a.jpg',
      'http://pbs.twimg.com/media/a.jpg',
      'https://pbs.twimg.com:8443/media/a.jpg',
      'https://www.youtube.com/watch?v=x',
      'not an address',
    ].forEach((elsewhere) => assert.equal(tweetMediaUrl(elsewhere), elsewhere, elsewhere));
  });
});

test('what is said of links to X names all who are asked, and all that send something', () => {
  const said = [fxTwitterAskerNote()];
  onServedPage(() => said.push(fxTwitterAskerNote()));
  assert.match(said[0], /, Dirac asks FxTwitter for the post, .*your IP address/);
  assert.match(said[1], /, your Dirac server asks FxTwitter for the post, /);
  said.forEach((note) => {
    assert.match(note, /Pictures and videos come .*from X or FxTwitter\./);
    assert.match(note, /If FxTwitter has no answer, your homeserver is asked\.$/);
  });
  // Several pictures of a post come as one, from FxTwitter.
  assert.ok(onTweetMediaHost('https://mosaic.fxtwitter.com/jpeg/20/a/b'));
});

test("only X's own media hosts count as a tweet's media", () => {
  assert.ok(onTweetMediaHost('https://video.twimg.com/ext_tw_video/1/a.mp4'));
  assert.ok(onTweetMediaHost('https://pbs.twimg.com/media/a.jpg'));
  [
    'http://video.twimg.com/a.mp4',
    'https://video.twimg.com:8443/a.mp4',
    'https://video.twimg.com.example.net/a.mp4',
    'https://videos.example.net/a.mp4',
    'not an address',
  ].forEach((url) => assert.equal(onTweetMediaHost(url), false, url));
});
