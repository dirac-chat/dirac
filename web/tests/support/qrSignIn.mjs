// What the suites of a sign-in with a QR code share: the pages the user
// approves the new device on, which are the homeserver's own.

/**
 * Approves a new device on `page`, which the app opened: signs in to the
 * homeserver's page if it asks, gives it the code the new device shows if it
 * asks for that, and consents.
 */
export const approveOn = async (page, account, userCode, patience) => {
  const username = page.locator('input[name="username"], input[name="identifier"]');
  const code = page.locator('input[name="code"]');
  // The homeserver's own page (Continuwuity's), or the one of its
  // authentication service.
  const own = page.locator('form:has(input[name="stage"][value="confirm"]) button');
  const consent = page.locator('button[name="action"][value="consent"]').or(own);
  // Whichever page comes: the homeserver may know this browser already, and
  // may fill in the code by itself.
  /* eslint-disable no-await-in-loop */
  for (;;) {
    await username.or(code).or(consent).first().waitFor(patience);
    if (await consent.isVisible()) break;
    if (await username.isVisible()) {
      await username.fill(account.user);
      await page.locator('input[name="password"]').fill(account.password);
      await page.locator('input[name="password"]').press('Enter');
      await username.waitFor({ state: 'detached', ...patience });
    } else {
      await code.fill(userCode);
      await code.press('Enter');
      await code.waitFor({ state: 'detached', ...patience });
    }
  }
  /* eslint-enable no-await-in-loop */
  if ((await own.count()) === 0) await page.locator('input[name="confirm_device"]').check();
  await consent.click();
  await consent.waitFor({ state: 'detached', ...patience });
};
