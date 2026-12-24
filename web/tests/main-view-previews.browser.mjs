// Previews of links in messages, in the whole app on the mock backend: what a
// person sees of a page before, while and after its preview is there, what
// they can do with it, and what is asked of whom. The answers of the
// homeserver are given by `world.preview`; nothing of the web is there, and
// whatever the page asks it for is written down.

import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';
import { mediaServer, message, mxc, picture, rowOf, say } from './support/mediaFiles.mjs';

const at = '/home/!harbor:example.org';
const TIDES = 'High tide is at noon';
const tall = { viewport: { width: 1280, height: 2600 } };

const address = (name) => `https://site.example/${name}`;
const link = (name, ...links) =>
  message(name, { msgtype: 'm.text', body: links.join(' ') || address(name) });

const height = async (view, name) => (await rowOf(view, name).boundingBox())?.height;

/** The room with the homeserver's media, and what is asked of anybody else. */
const opened = async (view) => {
  const server = await mediaServer(view.page);
  const elsewhere = [];
  await view.page.route(/^https:\/\/(?!matrix\.example\.org)/, (route) => {
    elsewhere.push(route.request().url());
    return route.abort();
  });
  await view.message(TIDES).waitFor();
  server.has('logo', picture(400, 400));
  server.has('shot', picture(1200, 500));
  return { server, elsewhere };
};

const PAGE = {
  'og:title': 'The harbor',
  'og:description': 'Tides, berths and planks.',
  'og:site_name': 'Harbor News',
  'og:image': mxc('logo'),
};

await mainViewSuite((check) => {
  check(
    'a preview keeps its height while its picture loads',
    { at, screen: tall },
    async (view) => {
      const { server, elsewhere } = await opened(view);
      const youtube = 'https://www.youtube.com/watch?v=abcdefghijk';
      const film = { 'og:video': 'https://film.example/a.mp4', 'og:video:type': 'video/mp4' };
      const pages = {
        page: [address('page'), PAGE],
        lost: [address('lost'), { ...PAGE, 'og:image': mxc('nowhere') }],
        film: [address('film'), { 'og:title': 'A film', 'og:image': mxc('shot'), ...film }],
        youtube: [youtube, { 'og:title': 'A film', 'og:image': mxc('shot') }],
        picture: [
          address('picture.png'),
          { 'og:image': mxc('shot'), 'og:image:width': 1200, 'og:image:height': 500 },
        ],
      };
      const release = ['logo', 'shot', 'nowhere'].map((name) => server.holds(name));
      for (const [name, [url, answer]] of Object.entries(pages)) {
        await view.world('preview', url, answer);
        await say(view, link(name, url));
      }
      const row = (name) => rowOf(view, name);
      await row('page').getByText('Tides, berths and planks.').waitFor();
      await row('film').getByRole('button', { name: 'Play video' }).waitFor();
      await row('youtube').getByRole('button', { name: 'Play A film' }).waitFor();
      await view.page.waitForTimeout(200);
      const names = Object.keys(pages);
      const before = await Promise.all(names.map((name) => height(view, name)));
      release.forEach((go) => go());
      for (const name of ['page', 'film', 'youtube', 'picture']) {
        await eventually(
          () =>
            row(name)
              .locator('img')
              .evaluateAll((all) => all.some((one) => one.naturalWidth)),
          true,
          name
        );
      }
      await view.page.waitForTimeout(200);
      const after = await Promise.all(names.map((name) => height(view, name)));
      assert.deepEqual(after, before);
      assert.deepEqual(elsewhere, [], 'nobody but the homeserver is asked');
    }
  );

  check('a page with little or nothing to show', { at }, async (view) => {
    const { page } = view;
    await opened(view);
    const answers = {
      words: { 'og:title': 'The harbor', 'og:description': 'Planks '.repeat(150) },
      nothing: {},
      refused: null,
      odd: { 'og:title': 5, 'og:description': ['x'], 'og:image': { a: 1 } },
    };
    const names = Object.keys(answers);
    for (const name of names) {
      await view.world('preview', address(name));
      await say(view, link(name));
    }
    // While nobody has answered, an empty card stands below each link.
    for (const name of names) {
      await rowOf(view, name).getByRole('button', { name: 'Collapse preview' }).waitFor();
    }
    for (const name of names) await view.world('preview', address(name), answers[name]);
    const more = rowOf(view, 'words').getByText('Read more', { exact: true });
    await more.waitFor();
    for (const name of ['nothing', 'refused', 'odd']) {
      await eventually(
        () => rowOf(view, name).getByRole('button', { name: 'Collapse preview' }).count(),
        0,
        name
      );
      assert.equal((await rowOf(view, name).innerText()).includes(address(name)), true);
    }
    const short = await height(view, 'words');
    await more.click();
    await more.waitFor({ state: 'detached' });
    assert.ok((await height(view, 'words')) > short, 'the whole text');
    await page.waitForTimeout(50);
  });

  check('a preview shows the site it leads to', { at }, async (view) => {
    await opened(view);
    const links = {
      plain: address('page'),
      longer: `https://www.bay.example%2Ftides%3F${'a'.repeat(150)}@site.example/page`,
      named: 'https://site.example/?youtube.com/watch?v=abcdefghijk',
      turned: 'https://site.example/%E2%80%AEtides',
    };
    for (const [name, url] of Object.entries(links)) {
      await view.world('preview', url, { ...PAGE, 'og:site_name': 'Tides '.repeat(60).trim() });
      await say(view, link(name, url));
    }
    for (const name of Object.keys(links)) {
      const row = rowOf(view, name);
      await row.getByText('The harbor', { exact: true }).waitFor();
      const line = row.getByTestId('url-previews').getByRole('link').first();
      const text = await line.innerText();
      assert.match(text, /^Tides [\w ]+\s\| https:\/\/site\.example\//, name);
      assert.doesNotMatch(text, /bay\.example|YouTube|\u202e/, name);
      assert.equal(await row.getByRole('button', { name: /^Play/ }).count(), 0);
      // The site itself is within what the card shows of the line.
      const inSight = await line.evaluate((one) => {
        const range = document.createRange();
        const walker = document.createTreeWalker(one, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          const { nodeValue } = walker.currentNode;
          const at = nodeValue.indexOf('site.example');
          if (at < 0) continue;
          range.setStart(walker.currentNode, at);
          range.setEnd(walker.currentNode, at + 'site.example'.length);
          return range.getBoundingClientRect().right <= one.getBoundingClientRect().right;
        }
        return false;
      });
      assert.ok(inSight, name);
    }
  });

  check('the names of a site and its page show whole where there is room', { at }, async (view) => {
    await opened(view);
    const LONG_NAME = 'The Harbor News of Today';
    const team = 'harbor-plans-git-main-pier-team.example';
    const words = { 'og:title': 'The harbor', 'og:description': 'Tides, berths and planks.' };
    const cards = {
      short: ['https://a.example/b', { ...PAGE, 'og:title': 'Port' }],
      team: [`https://${team}/noon`, words],
      named: [`https://www.${team}/noon`, { ...words, 'og:site_name': LONG_NAME }],
      pictured: [`https://www.${team}/tides`, { ...PAGE, 'og:site_name': LONG_NAME }],
    };
    for (const [name, [url, answer]] of Object.entries(cards)) {
      await view.world('preview', url, answer);
      await say(view, link(name, url));
    }
    const line = (name) => rowOf(view, name).getByTestId('url-previews').getByRole('link').first();
    await eventually(() => line('short').innerText(), 'Harbor News | https://a.example/b');
    const cut = (name) =>
      line(name).evaluate((one) =>
        [one, ...one.children].some((part) => part.scrollWidth > part.clientWidth + 1)
      );
    assert.equal(await cut('short'), false, 'the name of a site before a short address');
    await eventually(() => line('team').innerText(), `https://${team}/noon`);
    // Without room for both, the end of the site shows after what there is of
    // the name, in a card that is no narrower for it.
    const shown = /^The Harbor News of Today\s\| https:\/\/…([\w.-]+)\/(?:noon|tides)$/;
    for (const [name, width] of Object.entries({ named: 400, pictured: 400, phone: 280 })) {
      if (name === 'phone') await view.page.setViewportSize({ width: 360, height: 800 });
      const one = line(name === 'phone' ? 'named' : name);
      await eventually(async () => shown.test(await one.innerText()), true, name);
      const [, end] = (await one.innerText()).match(shown);
      assert.ok(`www.${team}`.endsWith(end) && end.length > 10, end);
      const { left, card } = await one.evaluate((element) => {
        const words = element.lastChild;
        const range = document.createRange();
        range.setStart(words, 0);
        range.setEnd(words, words.data.lastIndexOf('/'));
        const own = element.getBoundingClientRect();
        const whole = element.closest('[data-testid="url-previews"]').getBoundingClientRect();
        return { left: own.right - range.getBoundingClientRect().right, card: whole.width };
      });
      assert.ok(left >= 0 && left < 60, `${name}: ${left} px left after the site`);
      assert.ok(card >= width, `${name}: ${card} px`);
    }
    // A short site stays whole beside a picture on a phone, too.
    await eventually(() => line('short').innerText(), 'Harbor News | https://a.example/b');
  });

  check('what is read stays in place while previews come and go', { at }, async (view) => {
    const { page } = view;
    await opened(view);
    const pages = { goes: {}, grows: { ...PAGE, 'og:description': 'Planks '.repeat(60) } };
    // Each link in turn stands above what is read, or at its lower end.
    for (const place of ['above', 'below']) {
      for (const name of Object.keys(pages)) {
        const id = `${name}-${place}`;
        const lines = (from) =>
          Array.from({ length: 40 }, (_, index) =>
            message(`${id}-${from}${index}`, { msgtype: 'm.text', body: `Line ${from}${index}` })
          );
        await view.world('preview', address(id));
        await say(view, ...lines('a'), link(id), ...lines('b'));
        const { y: top, height: tall } = await view.timeline.boundingBox();
        const wanted = place === 'above' ? top - 160 : top + tall - 80;
        // Up to the link, then as far as it takes for it to stand there.
        await eventually(async () => {
          const box = await rowOf(view, id)
            .boundingBox({ timeout: 200 })
            .catch(() => null);
          if (box && Math.abs(box.y - wanted) < 12) return true;
          await view.wheel(box ? box.y - wanted : -500);
          await page.waitForTimeout(80);
          return false;
        }, true);
        await rowOf(view, id).getByRole('button', { name: 'Collapse preview' }).waitFor();
        const before = await view.settled('Line ');
        const tallBefore = await height(view, id);
        await view.world('preview', address(id), pages[name]);
        await eventually(async () => (await height(view, id)) !== tallBefore, true, 'it changed');
        const after = await view.settled('Line ');
        const moved = before.flatMap(({ text, top: was }) => {
          const now = after.find((one) => one.text === text);
          return now && now.top !== was ? [now.top - was] : [];
        });
        assert.deepEqual(moved, [], `${name}, ${place}`);
        await view.button('Jump to Latest').click();
        await view.sees(view.message('Line b39').last());
      }
    }
  });

  check('a preview is put away and taken out again', { at }, async (view) => {
    await opened(view);
    await view.world('preview', address('page'), PAGE);
    await say(view, link('page'));
    const row = rowOf(view, 'page');
    const title = row.getByText('The harbor', { exact: true });
    await title.waitFor();
    await row.getByRole('button', { name: 'Collapse preview' }).click();
    await title.waitFor({ state: 'detached' });
    // Also after the app was opened again.
    await view.page.reload();
    await view.message(TIDES).waitFor();
    await view.world('preview', address('page'), PAGE);
    await say(view, link('page'));
    await row.getByRole('button', { name: 'Show preview' }).waitFor();
    assert.equal(await title.count(), 0);
    await row.getByRole('button', { name: 'Show preview' }).click();
    await title.waitFor();
  });

  check('the picture of a preview opens large', { at }, async (view) => {
    const { server } = await opened(view);
    server.has('boat', picture(500, 400));
    const second = { 'og:title': 'The boats', 'og:image': mxc('boat') };
    await view.world('preview', address('one'), PAGE);
    await view.world('preview', address('two'), second);
    await say(view, link('both', address('one'), address('two')));
    await rowOf(view, 'both').getByRole('button', { name: 'The harbor', exact: true }).click();
    const large = view.over.locator('img').first();
    await eventually(() => large.getAttribute('alt'), 'The harbor');
    // On to the picture of the message's other link, and no further.
    await view.page.keyboard.press('ArrowRight');
    await eventually(() => large.getAttribute('alt'), 'The boats');
    assert.equal(await view.button('Next image').isDisabled(), true);
    await view.page.keyboard.press('Escape');
    await large.waitFor({ state: 'detached' });
  });

  check('nothing is played or asked elsewhere before Play', { at }, async (view) => {
    const { elsewhere } = await opened(view);
    // A player that cannot have its film is gone at once: each is written
    // down as it comes, and what it tells the page. Its own request says less:
    // Chrome gives the player a process of its own, and what that asks right
    // away can pass the suite's route by.
    await view.page.evaluate(() => {
      window.players = [];
      new MutationObserver((changes) =>
        changes.forEach(({ addedNodes }) =>
          addedNodes.forEach((node) => {
            if (!(node instanceof Element)) return;
            const frames = node.matches('iframe') ? [node] : node.querySelectorAll('iframe');
            frames.forEach((frame) =>
              window.players.push(frame.srcdoc.match(/<source src="([^"]*)"/)?.[1] ?? frame.src)
            );
          })
        )
      ).observe(document.body, { childList: true, subtree: true });
      window.refusals = 0;
      window.addEventListener('message', ({ data }) => {
        if (data === 'dirac-preview-video-failed') window.refusals += 1;
      });
    });
    const players = () => view.page.evaluate(() => window.players);
    const film = { 'og:video': 'https://film.example/a.mp4', 'og:video:type': 'video/mp4' };
    await view.world('preview', address('film'), { 'og:title': 'A film', ...film });
    await say(view, link('film'));
    const play = rowOf(view, 'film').getByRole('button', { name: 'Play video' });
    await play.waitFor();
    await view.page.waitForTimeout(200);
    assert.deepEqual(elsewhere, []);
    assert.deepEqual(await players(), []);
    await play.click();
    await eventually(players, ['https://film.example/a.mp4']);
    await eventually(() => view.page.evaluate(() => window.refusals), 1);
    // It cannot be had: the card stays, without a player that never starts.
    await rowOf(view, 'film').locator('iframe').waitFor({ state: 'detached' });
    assert.equal(await play.count(), 0);
    assert.equal(await rowOf(view, 'film').getByText('A film', { exact: true }).count(), 1);
  });

  check(
    'with previews or media held back',
    { at, settings: { mediaAutoLoad: 'never' } },
    async (view) => {
      const { server } = await opened(view);
      await view.world('preview', address('page'), PAGE);
      await view.world('preview', address('picture.png'), { 'og:image': mxc('shot') });
      await say(view, link('page'), link('picture', address('picture.png')));
      const row = rowOf(view, 'page');
      await row.getByText('Tides, berths and planks.').waitFor();
      await view.page.waitForTimeout(200);
      assert.deepEqual(server.asked, [], 'the words come, the picture waits');
      await row.getByRole('button', { name: 'View image', exact: true }).click();
      await row.getByRole('button', { name: 'The harbor', exact: true }).waitFor();
      const direct = rowOf(view, 'picture');
      await direct.getByRole('button', { name: 'View image', exact: true }).click();
      await direct.locator('img').waitFor();
    }
  );

  check('with previews turned off', { at, settings: { urlPreview: false } }, async (view) => {
    await opened(view);
    await view.world('preview', address('page'), PAGE);
    await say(view, link('page'));
    await rowOf(view, 'page').getByText(address('page')).waitFor();
    await view.page.waitForTimeout(200);
    const asked = await view.asked('raw.request');
    assert.equal(JSON.stringify(asked).includes('preview_url'), false);
    assert.equal(await rowOf(view, 'page').getByText('The harbor').count(), 0);
  });
});
