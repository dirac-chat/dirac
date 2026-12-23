// Opens the settings of the real client and reads them, as someone at the
// screen does. The settings stand over the page they were opened from, and
// are one place on every width: a menu, and the page chosen in it, which on a
// phone lies over the menu.

/** The open settings, the user's own as well as a room's or a space's. */
export const settingsOf = (page) => page.getByTestId('settings');

/** The row of one setting, by its id in `features/preferences/catalogue.ts`. */
export const settingRow = (page, id) => settingsOf(page).locator(`[data-setting="${id}"]`);

/** The row of a signed-in device, by its ID. */
export const deviceRow = (page, id) => settingRow(page, 'deviceList').locator(`[data-row="${id}"]`);

/** Opens a page of the settings that are open, by the name the menu has for it. */
export const openPage = async (page, name, patience) => {
  const settings = settingsOf(page);
  await settings.locator('[data-settings-menu]').waitFor({ state: 'attached', ...patience });
  const entry = settings.locator('[data-settings-menu]').getByRole('button', { name, exact: true });
  // A phone's page covers the menu, which takes no press then.
  if (await entry.evaluate((el) => el.closest('[inert]') !== null, null, patience)) {
    await settings.getByRole('button', { name: 'All settings', exact: true }).click(patience);
  }
  await entry.click(patience);
  await settings.getByRole('heading', { level: 1, name, exact: true }).waitFor(patience);
};

/** Opens the user's own settings by the gear, and in them the page `name`. */
export const openSettings = async (page, name, patience) => {
  if ((await settingsOf(page).count()) === 0) {
    await page.getByTestId('account-tab').click(patience);
  }
  if (name) await openPage(page, name, patience);
  return settingsOf(page);
};

/** Opens the settings of the room on screen from its menu, and in them the page `name`. */
export const openRoomSettings = async (page, name, patience) => {
  await page.getByRole('button', { name: 'More options', exact: true }).click(patience);
  await page.getByRole('button', { name: 'Room Settings', exact: true }).click(patience);
  if (name) await openPage(page, name, patience);
  return settingsOf(page);
};

export const closeSettings = async (page, patience) => {
  await page.keyboard.press('Escape');
  await settingsOf(page).waitFor({ state: 'detached', ...patience });
};

/** Logs the open account out of this device, and answers the question. */
export const logOut = async (page, patience) => {
  await openSettings(page, undefined, patience);
  await settingsOf(page)
    .locator('[data-settings-menu]')
    .getByRole('button', { name: /^Log out/ })
    .click(patience);
  await page
    .getByTestId('logout-dialog')
    .getByRole('button', { name: 'Logout', exact: true })
    .click(patience);
};

/** Opens the dialog that saves the message keys as a file, with its password given. */
export const exportKeys = async (page, password, patience) => {
  await settingRow(page, 'keyFile')
    .getByRole('button', { name: 'Export message keys' })
    .click(patience);
  const dialog = page.getByTestId('export-keys');
  await dialog.getByLabel('New password', { exact: true }).fill(password, patience);
  await dialog.getByLabel('The password again', { exact: true }).fill(password, patience);
  return dialog;
};

/** Opens what the page says of the message backup, and offers to do with it. */
export const backupDetails = async (page, patience) => {
  await settingRow(page, 'backup')
    .getByRole('button', { name: 'Details of the message backup' })
    .click(patience);
  const dialog = page.getByTestId('message-backup');
  await dialog.waitFor(patience);
  return dialog;
};

/**
 * Flips a switch of the settings, which are closed before and after.
 * Answers with what it says then.
 */
export const flipSetting = async (page, name, id, patience) => {
  await openSettings(page, name, patience);
  const toggle = settingRow(page, id).getByRole('switch');
  await toggle.click(patience);
  const on = await toggle.getAttribute('aria-checked');
  await closeSettings(page, patience);
  return on;
};

/** From Storage, open: has every message of an encrypted room fetched for the search. */
export const indexRoom = async (page, name, patience) => {
  const settings = settingsOf(page);
  await settings.getByRole('button', { name: /^Indexed rooms/ }).click(patience);
  // Seen messages put a room in the list by themselves.
  const listed = settings.getByRole('switch', { name: `Fetch all messages of ${name}` });
  const add = settings.getByRole('button', { name: 'Index another room' });
  await listed.or(add).first().waitFor(patience);
  if ((await listed.count()) > 0) await listed.click(patience);
  else {
    await add.click(patience);
    await page.getByRole('menuitemradio', { name, exact: true }).click(patience);
  }
  await settings
    .getByRole('switch', { name: `Fetch all messages of ${name}`, checked: true })
    .waitFor(patience);
};
