import test from 'node:test';
import assert from 'node:assert/strict';
import { isWebKitGtk, notePause, notePlay, playWhenLoaded, restartVideo } from './videoLoop';

test('only WebKitGTK restarts videos to loop them', () => {
  // The Linux desktop app, and GNOME Web.
  assert.ok(
    isWebKitGtk(
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15'
    )
  );
  assert.ok(
    isWebKitGtk(
      'Mozilla/5.0 (X11; Ubuntu; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15 Epiphany/605.1.15'
    )
  );
  // Chromium and Android's web view, Firefox, and Safari loop as usual.
  assert.ok(
    !isWebKitGtk(
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'
    )
  );
  assert.ok(
    !isWebKitGtk(
      'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/140.0.0.0 Mobile Safari/537.36'
    )
  );
  assert.ok(!isWebKitGtk('Mozilla/5.0 (X11; Linux x86_64; rv:145.0) Gecko/20100101 Firefox/145.0'));
  assert.ok(
    !isWebKitGtk(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15'
    )
  );
});

const fakeVideo = () => {
  const video = {
    ended: false,
    loads: 0,
    load() {
      video.loads += 1;
    },
    play: () => Promise.resolve(),
    readyState: 0,
    addEventListener: () => undefined,
  };
  return video;
};

test('a video that ended plays again', () => {
  const video = fakeVideo();
  // The end pauses it first: that pause is not the user's.
  video.ended = true;
  notePause(video);
  restartVideo(video);
  assert.equal(video.loads, 1);
});

test('a video the user paused stays paused when an ended comes after', () => {
  const video = fakeVideo();
  notePause(video);
  video.ended = true;
  restartVideo(video);
  assert.equal(video.loads, 0);
  // Played again, it loops again.
  notePlay(video);
  restartVideo(video);
  assert.equal(video.loads, 1);
});

test('a video moved back from its end before its ended came is left playing', () => {
  const video = fakeVideo();
  video.ended = false;
  restartVideo(video);
  assert.equal(video.loads, 0);
});

test('where it must wait, a sound or video starts once its metadata has loaded', () => {
  const listeners: Record<string, () => void> = {};
  let plays = 0;
  const media = {
    readyState: 0,
    play: () => {
      plays += 1;
      return Promise.resolve();
    },
    addEventListener: (name: string, listener: () => void) => {
      listeners[name] = listener;
    },
  };
  playWhenLoaded(media as unknown as HTMLMediaElement, true);
  assert.equal(plays, 0);
  listeners.loadedmetadata();
  assert.equal(plays, 1);
  // Loaded already, or anywhere else: at once.
  media.readyState = 1;
  playWhenLoaded(media as unknown as HTMLMediaElement, true);
  media.readyState = 0;
  playWhenLoaded(media as unknown as HTMLMediaElement, false);
  assert.equal(plays, 3);
});
