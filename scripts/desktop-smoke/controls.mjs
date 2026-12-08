import { eventually } from '../../web/tests/support/webdriver.mjs';

export async function findControl(session, mac, [css, ...paths]) {
  if (!mac) return session.find(css);
  // Give Mac2 each accessibility locator separately.
  for (const xpath of paths) {
    const matches = await session.find(xpath, 'xpath');
    if (matches.length > 0) return matches;
  }
  return [];
}

export async function resetFixtureSession(roomName, textPresent, logout) {
  const state = await eventually(async () => {
    if (await textPresent('Homeserver')) return { signedOut: true };
    if (await textPresent(roomName)) return { signedOut: false };
    return undefined;
  }, { what: 'the fixture session or the logged-out screen' });
  if (!state.signedOut) await logout();
}
