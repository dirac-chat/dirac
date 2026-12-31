// Everything that takes the place of a call, and what of its buttons is at hand meanwhile.
import { GARDEN } from './callView.mjs';
import { closeSettings, openRoomSettings, settingsOf } from './openSettings.mjs';

/** The windows of `call.browser.mjs`, and where the chat of a call stands in them. */
export const CALL_WINDOWS = [
  { width: 1376, height: 1032, place: 'beside' },
  { width: 1032, height: 1376, place: 'below' },
  { width: 683, height: 1032, place: 'below' },
  { width: 674, height: 841, place: 'below' },
  { width: 390, height: 844, place: 'instead' },
];

/**
 * How each of them opens over the call in Harbor Plans, and how it goes again. The chat of a
 * small window has a way only to those with `overChat`.
 */
export const callCovers = (view, call, phone) => {
  const { page } = view;
  const fromHeader = async (name, item) => {
    const button = view.button(name).first();
    if (await button.isVisible()) return button.click();
    await view.button('More options').first().click();
    return page.getByTestId(item).click();
  };
  const list = (name) => page.getByRole('complementary', { name });
  const close = async (name) => {
    await list(name)
      .getByRole('button', { name: /^(Close|Back)$/ })
      .click();
    await list(name).waitFor({ state: 'detached' });
  };
  const goTo = (hash) =>
    page.evaluate((to) => {
      window.location.hash = to;
    }, hash);
  return {
    'the pinned messages': {
      open: () => fromHeader(/^Pinned messages/, 'room-menu-pinned'),
      there: () => list('Pinned Messages').waitFor(),
      shut: () => close('Pinned Messages'),
    },
    'the recent mentions': {
      open: () => fromHeader('Recent mentions', 'room-menu-mentions'),
      there: () => list('Recent Mentions').waitFor(),
      shut: () => close('Recent Mentions'),
    },
    'the search': {
      overChat: true,
      open: () => goTo('/home/search/'),
      there: () => page.getByPlaceholder('Search by keyword').waitFor(),
      shut: () => page.goBack(),
    },
    'another room': {
      overChat: true,
      open: () => goTo(`/home/${encodeURIComponent(GARDEN)}/`),
      there: () => view.sees(view.message('Rain is due tonight')),
      shut: () => page.goBack(),
    },
    'the settings': {
      open: () => openRoomSettings(page),
      there: () => settingsOf(page).waitFor(),
      shut: async () => {
        // The bar beside them has the focus, and Escape is not for them then.
        await settingsOf(page).focus();
        await closeSettings(page);
      },
    },
    ...(phone && {
      'the list of rooms': {
        /** It slides over the room, of which a strip stays in sight. */
        overRoom: true,
        open: () => view.button('Back').click(),
        there: () => view.sees(view.row('Garden Club')),
        shut: () => call.bar.getByRole('button', { name: 'Harbor Plans' }).click(),
      },
    }),
  };
};

/** The buttons of this name that a press at their middle would reach. */
export const reached = async (page, name) => {
  const all = await page.getByRole('button', { name }).all();
  const hits = await Promise.all(
    all.map((one) =>
      one
        .evaluate((button) => {
          const { left, top, width, height } = button.getBoundingClientRect();
          const hit = document.elementFromPoint(left + width / 2, top + height / 2);
          return width > 0 && !!hit && button.contains(hit);
        }, undefined)
        // It went meanwhile.
        .catch(() => false)
    )
  );
  return all.filter((_, index) => hits[index]);
};
export const MUTE = /^(Mute|Unmute) Microphone$/;
export const END = /^End$/;

/** The size of the screen, which stays as the window gets another one: Playwright changes both. */
export const onScreen = (width, height) => ({
  first: ({ context }) =>
    context.addInitScript(
      (sides) =>
        Object.entries(sides).forEach(([side, px]) =>
          Object.defineProperty(Screen.prototype, side, { configurable: true, get: () => px })
        ),
      { width, height }
    ),
});
