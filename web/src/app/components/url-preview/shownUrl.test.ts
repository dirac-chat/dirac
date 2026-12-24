import assert from 'node:assert/strict';
import test from 'node:test';
import { shownParts, shownUrl, youTubeVideoId } from './shownUrl';

test('an address is shown in readable letters', () => {
  const same = [
    'https://harbor.example/tides?day=today#noon',
    'http://harbor.example:8080/',
    'https://münchen.example/straße',
    'HTTPS://Harbor.example',
    'https://harbor.example/a@b',
  ];
  same.forEach((url) => assert.equal(shownUrl(url), url));
  assert.equal(
    shownUrl('https://harbor.example/caf%C3%A9%20au%20lait'),
    'https://harbor.example/café au lait'
  );
  assert.equal(shownUrl('https://harbor.example/50%'), 'https://harbor.example/50%');
  // Marks that Persian and emoji are written with are part of the words.
  assert.equal(shownUrl('https://harbor.example/%E2%80%8D'), 'https://harbor.example/\u200d');
});

test('an address is shown with the site it leads to', () => {
  const cases = {
    'https://ann@harbor.example/tides': 'https://harbor.example/tides',
    'https://www.bay.example%2Ftides%3Fday=today@harbor.example/': 'https://harbor.example/',
    'https://www.bay.example:443@harbor.example/': 'https://harbor.example/',
    'https://bay.example\\@harbor.example/': 'https://bay.example\\@harbor.example/',
    'https://harbor%2Eexample/tides': 'https://harbor.example/tides',
  };
  Object.entries(cases).forEach(([url, shown]) => {
    assert.equal(shownUrl(url), shown);
    assert.ok(shownUrl(url).startsWith(`https://${new URL(url).host}`), url);
  });
  // All of it, however long: a line without room for it cuts it itself.
  const site = `bay.example.${'tides.'.repeat(20)}harbor.example`;
  assert.equal(shownUrl(`https://${site}/noon`), `https://${site}/noon`);
  assert.deepEqual(shownParts(`https://ann@${site}/noon`), {
    scheme: 'https://',
    site,
    rest: '/noon',
  });
  // A sign that only looks like the end of the site is told as what it is.
  const slash = 'https://bay\u2044tides.harbor.example/';
  assert.equal(shownUrl(slash), `https://${new URL(slash).host}/`);
});

test('nothing in an address turns or breaks the text it is shown in', () => {
  assert.equal(
    shownUrl('https://harbor.example/%E2%80%AEtides%0Anoon'),
    'https://harbor.example/%E2%80%AEtides%0Anoon'
  );
  assert.equal(
    shownUrl('https://harbor.example/\u202etides'),
    'https://harbor.example/%E2%80%AEtides'
  );
  assert.equal(shownUrl('no address\u202e'), 'no address%E2%80%AE');
  assert.doesNotMatch(shownUrl('https://harbor\u202e.example/'), /\u202e/);
});

test('a video of YouTube is known by its address alone', () => {
  const id = 'aB3-_dE5fG7';
  [
    `https://www.youtube.com/watch?v=${id}`,
    `https://youtube.com/watch?v=${id}&t=3`,
    `https://m.youtube.com/watch?v=${id}`,
    `https://music.youtube.com/watch?v=${id}`,
    `https://youtu.be/${id}?t=3`,
    `http://WWW.YouTube.com/shorts/${id}`,
  ].forEach((url) => assert.equal(youTubeVideoId(url), id, url));
  [
    `https://harbor.example/?youtube.com/watch?v=${id}`,
    `https://harbor.example/youtu.be/${id}`,
    `https://notyoutube.com/watch?v=${id}`,
    `https://youtube.com.harbor.example/watch?v=${id}`,
    `https://youtube.com/watch?v=${id}`.replace('youtube.com', 'youtube.com@harbor.example'),
    'https://www.youtube.com/@harbor',
    'youtube',
  ].forEach((url) => assert.equal(youTubeVideoId(url), undefined, url));
});
